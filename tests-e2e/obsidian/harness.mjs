// Drives real Obsidian windows (flatpak, under Xvfb) through the Chrome DevTools Protocol.
// Safety: each instance gets its own --user-data-dir / XDG_CONFIG_HOME (no access to the user's
// Obsidian config or vault list) and a sandbox WITHOUT home access except one trial vault folder.

import { spawn, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";

export const REPO = resolve(new URL("../..", import.meta.url).pathname);
export const SCRATCH = join(homedir(), ".cache", "mc-obsidian-e2e");
export const DISPLAY = process.env.MC_DISPLAY ?? ":97";
const ALLOWED_VAULTS = [
	join(homedir(), "Projects", "MeetingComposer-TestVault-A"),
	join(homedir(), "Projects", "MeetingComposer-TestVault-B"),
];

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function waitFor(cond, timeoutMs = 15000, label = "condition", every = 25) {
	const start = Date.now();
	if (process.env.MC_VERBOSE) console.log(`  … ${label}`);
	for (;;) {
		let ok = false;
		try {
			ok = await cond();
		} catch {
			ok = false;
		}
		if (ok) return Date.now() - start;
		if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${label}`);
		await sleep(every);
	}
}

export function startXvfb() {
	const sock = `/tmp/.X11-unix/X${DISPLAY.slice(1)}`;
	if (existsSync(sock)) return null;
	const p = spawn("Xvfb", [DISPLAY, "-screen", "0", "1600x1000x24", "-nolisten", "tcp", "-ac"], { stdio: "ignore", detached: true });
	return p;
}

/** Installs the built plugin into a trial vault (and only a trial vault). */
export function installPlugin(vault, data) {
	if (!ALLOWED_VAULTS.includes(vault)) throw new Error(`refusing to touch ${vault}: not a trial vault`);
	const dir = join(vault, ".obsidian", "plugins", "meeting-composer");
	mkdirSync(dir, { recursive: true });
	for (const f of ["main.js", "manifest.json", "styles.css"]) cpSync(join(REPO, f), join(dir, f));
	if (data) writeFileSync(join(dir, "data.json"), JSON.stringify(data, null, 2));
	writeFileSync(join(vault, ".obsidian", "community-plugins.json"), JSON.stringify(["meeting-composer"]));
	writeFileSync(join(vault, ".obsidian", "app.json"), JSON.stringify({ promptDelete: false, alwaysUpdateLinks: true }));
}

export function resetVault(vault) {
	if (!ALLOWED_VAULTS.includes(vault)) throw new Error(`refusing to touch ${vault}: not a trial vault`);
	mkdirSync(vault, { recursive: true });
	for (const d of ["Atas", "Boards", ".trash", ".obsidian", "Notes"]) rmSync(join(vault, d), { recursive: true, force: true });
}

export class Obsidian {
	constructor(name, vault, port) {
		if (!ALLOWED_VAULTS.includes(vault)) throw new Error(`refusing to open ${vault}: not a trial vault`);
		this.name = name;
		this.vault = vault;
		this.port = port;
		this.profile = join(SCRATCH, `profile-${name}`);
		this.id = 0;
		this.pending = new Map();
	}

	launch() {
		rmSync(this.profile, { recursive: true, force: true });
		const userData = join(this.profile, "obsidian");
		mkdirSync(userData, { recursive: true });
		const vaultId = (this.name === "A" ? "a" : "b").repeat(16);
		writeFileSync(join(userData, "obsidian.json"), JSON.stringify({ vaults: { [vaultId]: { path: this.vault, ts: Date.now(), open: true } } }));
		const args = [
			"run",
			"--nofilesystem=host",
			"--nofilesystem=home",
			`--filesystem=${this.vault}`,
			`--filesystem=${this.profile}`,
			`--env=XDG_CONFIG_HOME=${this.profile}`,
			"--env=OBSIDIAN_CLEAN_CACHE=0",
			"--env=OBSIDIAN_DISABLE_GPU=1",
			"md.obsidian.Obsidian",
			`--user-data-dir=${userData}`,
			`--remote-debugging-port=${this.port}`,
			"--remote-allow-origins=*",
			"--no-sandbox",
			// two windows under Xvfb: keep both "foreground" (timers, rendering)
			"--disable-background-timer-throttling",
			"--disable-renderer-backgrounding",
			"--disable-backgrounding-occluded-windows",
		];
		this.proc = spawn("flatpak", args, {
			env: { ...process.env, DISPLAY, WAYLAND_DISPLAY: "", XDG_SESSION_TYPE: "x11" },
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		this.log = "";
		this.proc.stdout.on("data", d => (this.log += d));
		this.proc.stderr.on("data", d => (this.log += d));
	}

	async connect() {
		await waitFor(async () => {
			const list = await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json();
			this.target = list.find(t => t.type === "page" && String(t.url).startsWith("app://obsidian.md"));
			return !!this.target;
		}, 60000, `${this.name}: devtools target`, 250);
		this.ws = new WebSocket(this.target.webSocketDebuggerUrl);
		await new Promise((res, rej) => {
			this.ws.once("open", res);
			this.ws.once("error", rej);
		});
		this.ws.on("message", raw => {
			const msg = JSON.parse(String(raw));
			const p = this.pending.get(msg.id);
			if (p) {
				this.pending.delete(msg.id);
				msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
			}
		});
	}

	send(method, params = {}) {
		const id = ++this.id;
		this.ws.send(JSON.stringify({ id, method, params }));
		return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
	}

	/** Evaluate an expression (or async function body via `(async () => {...})()`) in Obsidian. */
	async eval(expression) {
		const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
		if (r.exceptionDetails) throw new Error(`${this.name}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
		return r.result.value;
	}

	async screenshot(file) {
		const r = await this.send("Page.captureScreenshot", { format: "png" });
		writeFileSync(file, Buffer.from(r.data, "base64"));
	}

	async close() {
		try {
			await this.eval("(() => { setTimeout(() => window.close(), 50); return true })()");
		} catch {
			/* ignore */
		}
		await sleep(1500);
		try {
			process.kill(-this.proc.pid, "SIGTERM");
		} catch {
			/* already gone */
		}
		this.ws?.close();
	}
}

export function readVaultFile(vault, path) {
	const f = join(vault, ...path.split("/"));
	return existsSync(f) ? readFileSync(f, "utf8") : null;
}

export function writeVaultFile(vault, path, text) {
	if (!ALLOWED_VAULTS.includes(vault)) throw new Error("not a trial vault");
	const f = join(vault, ...path.split("/"));
	mkdirSync(join(f, ".."), { recursive: true });
	writeFileSync(f, text);
}

export { execFileSync };
