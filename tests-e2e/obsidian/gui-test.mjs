// Two real Obsidian windows (trial vaults A and B) + a real sync server, driven through CDP.
//
//   npm run build && (cd ../Meeting_Card_Collab_Server && npm run build) && node tests-e2e/obsidian/gui-test.mjs
//   (MC_SERVER_DIR=<server checkout> to use another location)
//
// Checks: first sync with a conflict copy, live letters A -> B (latency), remote cursor with the
// user's name, concurrent typing in the same paragraph, Ctrl+Z only undoes your own typing,
// auto ids are added once, remote close happens once, offline (server down) edits merge,
// switching files in a tab never mixes documents.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { installPlugin, Obsidian, readVaultFile, resetVault, SCRATCH, sleep, startXvfb, waitFor, writeVaultFile, REPO } from "./harness.mjs";

const VA = join(homedir(), "Projects", "MeetingComposer-TestVault-A");
const VB = join(homedir(), "Projects", "MeetingComposer-TestVault-B");
const SHOTS = join(SCRATCH, "shots");
const results = [];
const check = (name, ok, detail = "") => {
	results.push({ name, ok, detail });
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

function freePort() {
	return new Promise(resolve => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const port = s.address().port;
			s.close(() => resolve(port));
		});
	});
}

const MEETING = `# Aveiro
## University of Aveiro
### Prof. Silva
Confirm lab equipment budget #open-card #calling ^card-k3x9f2

Ask for the quote by Friday.

# Coimbra
## City Council
Prepare the agenda #open-card ^card-p7q2m1

Shared paragraph: alpha beta gamma.
`;
const RECALLS = `# Aveiro
## University of Aveiro
### Prof. Silva
[[2026-11-20 Reunião#^card-k3x9f2|Confirm lab equipment budget]] %%recall:2026-11-26 10:15%%
- Quote received.
`;
const BOARD = JSON.stringify({
	version: 1, activePresetId: "v1",
	presets: [{ id: "v1", name: "Workflow", layout: "kanban", dropMode: "tag", columns: [
		{ id: "o", title: "Open", ruleType: "status", ruleValue: "open" },
		{ id: "c", title: "Calling", ruleType: "tag", ruleValue: "#calling" },
		{ id: "x", title: "Closed", ruleType: "status", ruleValue: "closed" },
	] }],
}, null, 2);

// ---------- server ----------
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const dataDir = join(SCRATCH, "server-data");
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(SHOTS, { recursive: true });
let server;
function startServer() {
	server = spawn(process.execPath, [join(process.env.MC_SERVER_DIR ?? join(REPO, "..", "Meeting_Card_Collab_Server"), "dist", "index.js")], {
		env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), DATA_DIR: dataDir, ENV_FILE: "/nonexistent", STORE_DEBOUNCE_MS: "300" },
		stdio: ["ignore", "inherit", "inherit"],
	});
	return waitFor(async () => (await fetch(base + "/health")).ok, 15000, "server up", 100);
}
async function stopServer() {
	if (server.exitCode !== null || server.signalCode !== null) return;
	server.kill("SIGTERM");
	await new Promise(r => server.once("exit", r));
}
await startServer();
const post = async (path, body, token) => {
	const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
	return r.json();
};
const ana = await post("/auth/register", { email: "ana@example.com", password: "password-ana", name: "Ana" });
const ws = await post("/workspaces", { name: "Equipa" }, ana.accessToken);
const invite = await post(`/workspaces/${ws.id}/invites`, { role: "editor" }, ana.accessToken);

// ---------- vaults ----------
resetVault(VA);
resetVault(VB);
writeVaultFile(VA, "Atas/2026-11-20 Reunião.md", MEETING);
writeVaultFile(VA, "Atas/2026-11-26 Meeting.md", RECALLS);
writeVaultFile(VA, "Boards/Ops.orgboard", BOARD);
writeVaultFile(VA, "Notes/private.md", "stays local\n");
writeVaultFile(VB, "Atas/2026-11-26 Meeting.md", "# Coimbra\nBruno wrote this before the first sync.\n");
const pluginData = { MeenutesDir: "Atas", collab: { serverUrl: base } };
installPlugin(VA, pluginData);
installPlugin(VB, pluginData);

const xvfb = startXvfb();
await sleep(500);
const A = new Obsidian("A", VA, 9351);
const B = new Obsidian("B", VB, 9352);
A.launch();
B.launch();

const P = `app.plugins.plugins["meeting-composer"]`;
const ED = `app.workspace.activeEditor?.editor`;

async function trustAndLoad(o) {
	await o.connect();
	// both windows behave as focused (y-codemirror only shares the cursor of a focused editor)
	await o.send("Emulation.setFocusEmulationEnabled", { enabled: true });
	await waitFor(() => o.eval(`!!document.querySelector(".modal-button-container button")`), 30000, `${o.name}: trust dialog`, 200);
	await o.eval(`(() => { const b = [...document.querySelectorAll(".modal-button-container button")].find(b => /Trust/.test(b.textContent)); b?.click(); return !!b })()`);
	await waitFor(() => o.eval(`!!${P}`), 30000, `${o.name}: plugin loaded`, 200);
	await o.eval(`(() => { document.querySelectorAll(".modal-close-button").forEach(b => b.click()); return true })()`);
	// test helpers inside Obsidian
	await o.eval(`(() => {
		window.__mc = {
			cm() { return app.workspace.activeEditor.editor.cm; },
			text() { return app.workspace.activeEditor?.editor?.getValue() ?? null; },
			async typeAt(anchorText, str, delay = 25, after = true) {
				for (const ch of str) {
					const cm = this.cm();
					const doc = cm.state.doc.toString();
					const at = doc.indexOf(anchorText);
					if (at < 0) throw new Error("anchor not found: " + anchorText);
					const pos = after ? at + anchorText.length : at;
					cm.dispatch({ changes: { from: pos, insert: ch }, selection: { anchor: pos + 1 }, userEvent: "input.type", scrollIntoView: true });
					if (after) anchorText = anchorText + ch;
					await new Promise(r => setTimeout(r, delay));
				}
				return true;
			},
			cursorTo(text) { const cm = this.cm(); const at = cm.state.doc.toString().indexOf(text); cm.dispatch({ selection: { anchor: at }, userEvent: "select" }); return at; },
		};
		return true;
	})()`);
}

try {
	await Promise.all([trustAndLoad(A), trustAndLoad(B)]);
	check("both trial vaults open in Obsidian with the plugin enabled", true,
		`${await A.eval("app.vault.getName()")} / ${await B.eval("app.vault.getName()")}`);

	// ---------- log in, first sync ----------
	await A.eval(`(async () => { const p = ${P}; await p.collab.login("ana@example.com", "password-ana"); const w = (await p.collab.workspaces())[0]; await p.collab.chooseWorkspace(w); p.settings.collab.enabled = true; await p.saveSettings(); await p.collab.start(); return true })()`);
	await waitFor(() => A.eval(`${P}.collab.status()?.state === "online"`), 20000, "A online");
	await B.eval(`(async () => { const p = ${P}; await p.collab.register("bruno@example.com", "password-bruno", "Bruno", ${JSON.stringify(invite.code)}); p.settings.collab.enabled = true; await p.saveSettings(); await p.collab.start(); return true })()`);
	await waitFor(() => B.eval(`${P}.collab.status()?.state === "online"`), 20000, "B online");
	await waitFor(() => readVaultFile(VB, "Atas/2026-11-20 Reunião.md") === MEETING, 10000, "B downloaded");
	const copies = readdirSync(join(VB, "Atas")).filter(f => f.includes("(conflict "));
	check("first sync in B: notes downloaded, B's differing note kept as a conflict copy", copies.length === 1 && readVaultFile(VB, `Atas/${copies[0]}`)?.includes("Bruno wrote this"), copies.join(", "));
	check("first sync creates no conflict copy in A (A uploaded first)", readdirSync(join(VA, "Atas")).every(f => !f.includes("(conflict ")));
	check("first sync: the server version won for the differing note", readVaultFile(VB, "Atas/2026-11-26 Meeting.md") === RECALLS);
	check("private folder is not synced", !existsSync(join(VB, "Notes")));
	check("B's settings show the joined workspace", (await B.eval(`${P}.settings.collab.workspaceName`)) === "Equipa");
	await waitFor(() => A.eval(`${P}.collab.status()?.online.join(",") === "Ana,Bruno"`), 5000, "presence").catch(() => undefined);
	const online = await A.eval(`${P}.collab.status()?.online.join(",")`);
	check("status bar knows who is online", online === "Ana,Bruno", online);

	// ---------- same note in both windows ----------
	const NOTE = "Atas/2026-11-20 Reunião.md";
	for (const o of [A, B]) await o.eval(`app.workspace.openLinkText(${JSON.stringify(NOTE)}, "", false).then(() => true)`);
	await waitFor(() => A.eval(`${P}.collab.isBound(${JSON.stringify(NOTE)})`), 10000, "A bound");
	await waitFor(() => B.eval(`${P}.collab.isBound(${JSON.stringify(NOTE)})`), 10000, "B bound");
	check("editors bound to the shared document in both windows", true);

	// live letters A -> B
	const latencies = [];
	const word = " Ana types live";
	for (let i = 0; i < word.length; i++) {
		const prefix = "Ask for the quote by Friday." + word.slice(0, i + 1);
		await A.eval(`__mc.typeAt(${JSON.stringify("Ask for the quote by Friday." + word.slice(0, i))}, ${JSON.stringify(word[i])}, 0)`);
		const t0 = Date.now();
		await waitFor(() => B.eval(`__mc.text().includes(${JSON.stringify(prefix)})`), 3000, "letter reaches B", 5);
		latencies.push(Date.now() - t0);
	}
	latencies.sort((a, b) => a - b);
	const median = latencies[Math.floor(latencies.length / 2)];
	check("live letters A -> B (each keystroke visible in B's editor)", latencies[latencies.length - 1] < 1000,
		`median ${median} ms, max ${latencies[latencies.length - 1]} ms (includes CDP polling)`);

	await A.eval(`(() => { __mc.cm().focus(); __mc.cursorTo("Ana types live"); return true })()`);
	await waitFor(() => B.eval(`document.querySelectorAll(".cm-ySelectionInfo").length > 0`), 5000, "remote caret").catch(() => undefined);
	const caret = await B.eval(`[...document.querySelectorAll(".cm-ySelectionInfo")].map(e => e.textContent).join(",")`);
	const aCursor = await A.eval(`(() => { const f = ${P}.collab.engine.getFile(${JSON.stringify(NOTE)}); return JSON.stringify({ hasFocus: __mc.cm().hasFocus, docFocus: document.hasFocus(), cursor: !!f.awareness.getLocalState()?.cursor }) })()`);
	const bSees = await B.eval(`(() => { const f = ${P}.collab.engine.getFile(${JSON.stringify(NOTE)}); return [...f.awareness.getStates().values()].filter(s => s.user?.name === "Ana" && s.cursor).length })()`);
	check("B shows Ana's remote cursor with her name", caret.includes("Ana"), `labels: ${caret || "none"}; A ${aCursor}; Ana cursors known in B: ${bSees}`);
	await B.screenshot(join(SHOTS, "B-remote-cursor.png"));

	// concurrent typing in the same paragraph (both at once)
	await Promise.all([
		A.eval(`__mc.typeAt("alpha", " [Ana]", 20)`),
		B.eval(`__mc.typeAt("gamma", " [Bruno]", 20)`),
	]);
	await waitFor(async () => {
		const [ta, tb] = [await A.eval("__mc.text()"), await B.eval("__mc.text()")];
		return ta === tb && ta.includes("alpha [Ana] beta gamma [Bruno].");
	}, 8000, "concurrent typing converges");
	check("concurrent typing in the same paragraph converges identically in both editors", true);
	await waitFor(() => readVaultFile(VA, NOTE) === readVaultFile(VB, NOTE) && readVaultFile(VA, NOTE).includes("[Bruno]"), 15000, "disks converge");
	check("Obsidian saved the same text to both vaults' disks", true);

	// Ctrl+Z only undoes your own typing
	await B.eval(`__mc.typeAt("Prepare the agenda", " ZZ", 5)`);
	await waitFor(() => A.eval(`__mc.text().includes("Prepare the agenda ZZ")`), 5000, "ZZ reaches A");
	await A.eval(`__mc.typeAt("Shared paragraph:", " YY", 5)`);
	await waitFor(() => B.eval(`__mc.text().includes("Shared paragraph: YY")`), 5000, "YY reaches B");
	await sleep(600);
	await B.eval(`(() => { app.workspace.activeEditor.editor.undo(); return true })()`);
	await sleep(500);
	const afterUndo = await B.eval("__mc.text()");
	check("Ctrl+Z in B undoes B's own typing, not Ana's", !afterUndo.includes(" ZZ") && afterUndo.includes("Shared paragraph: YY"));
	await waitFor(() => A.eval(`!__mc.text().includes(" ZZ")`), 5000, "undo reaches A");

	// auto ids: Ana writes a card line; only her plugin assigns the id
	await A.eval(`__mc.typeAt("Shared paragraph: YY alpha [Ana] beta gamma [Bruno].", "\\n\\n## Mayor\\nCall the mayor #open-card", 15)`);
	await B.eval(`__mc.typeAt("Ask for the quote by Friday. Ana types live", " (B keeps typing)", 15)`); // triggers B's auto-id runs meanwhile
	await A.eval(`__mc.cursorTo("# Aveiro")`); // Ana leaves the line -> her auto id
	await waitFor(() => B.eval(`/Call the mayor #open-card \\^card-[a-z0-9]+/.test(__mc.text())`), 6000, "id reaches B");
	await sleep(1500);
	const idCount = (await B.eval("__mc.text()")).match(/Call the mayor #open-card( \^card-[a-z0-9]+)+/)?.[0]?.match(/\^card-/g)?.length;
	check("auto id assigned exactly once for a card typed by Ana", idCount === 1, `ids on the line: ${idCount}`);

	// remote close from a recall typed by Bruno: closed once (not twice by both plugins)
	await B.eval(`app.workspace.openLinkText("Atas/2026-11-26 Meeting.md", "", false).then(() => true)`);
	await waitFor(() => B.eval(`${P}.collab.isBound("Atas/2026-11-26 Meeting.md")`), 8000, "B bound to recall note");
	await B.eval(`__mc.typeAt("- Quote received.", "\\n\\n# Coimbra\\n## City Council\\n[[2026-11-20 Reunião#^card-p7q2m1|Prepare the agenda]] %%recall:2026-11-26 12:00%% #closed-card", 3)`);
	await waitFor(() => A.eval(`__mc.text().includes("Prepare the agenda #closed-card")`), 10000, "card closed in A's editor");
	await sleep(2500);
	const agendaLine = (await A.eval("__mc.text()")).split("\n").find(l => l.includes("Prepare the agenda"));
	check("remote close: the card is closed once (one #closed-card, no #open-card)",
		(agendaLine.match(/#closed-card/g) ?? []).length === 1 && !agendaLine.includes("#open-card"), agendaLine);

	// switching files inside one tab never mixes the documents
	const before = readVaultFile(VB, "Boards/Ops.orgboard");
	await A.eval(`app.workspace.openLinkText("Atas/2026-11-26 Meeting.md", "", false).then(() => true)`);
	await sleep(800);
	await A.eval(`__mc.typeAt("- Quote received.", " (A after switching)", 5)`);
	await waitFor(() => B.eval(`__mc.text().includes("(A after switching)")`), 5000, "edit after switching reaches B");
	await sleep(500);
	const noteInB = readVaultFile(VB, NOTE) ?? "";
	check("switching notes in A's tab keeps documents separate", !noteInB.includes("(A after switching)") && readVaultFile(VB, "Boards/Ops.orgboard") === before);

	// offline: server down, both edit, server back -> merge
	for (const o of [A, B]) await o.eval(`app.workspace.openLinkText(${JSON.stringify(NOTE)}, "", false).then(() => true)`);
	await waitFor(() => A.eval(`${P}.collab.isBound(${JSON.stringify(NOTE)})`), 8000, "A rebound");
	await waitFor(() => B.eval(`${P}.collab.isBound(${JSON.stringify(NOTE)})`), 8000, "B rebound");
	await stopServer();
	await waitFor(() => A.eval(`${P}.collab.status()?.state === "offline"`), 15000, "A offline");
	await A.eval(`__mc.typeAt("Confirm lab equipment budget", " (A offline)", 5)`);
	await B.eval(`__mc.typeAt("Call the mayor", " (B offline)", 5)`);
	await sleep(500);
	const statusOffline = await B.eval(`document.querySelector(".mc-collab-status")?.textContent`);
	check("status bar shows offline with pending changes", /Offline/.test(statusOffline ?? ""), statusOffline);
	await A.screenshot(join(SHOTS, "A-offline.png"));
	await startServer();
	await waitFor(async () => {
		const [ta, tb] = [await A.eval("__mc.text()"), await B.eval("__mc.text()")];
		return ta === tb && ta.includes("(A offline)") && ta.includes("(B offline)");
	}, 30000, "offline edits merge after reconnect");
	const copiesAfter = readdirSync(join(VB, "Atas")).filter(f => f.includes("(conflict ")).length + readdirSync(join(VA, "Atas")).filter(f => f.includes("(conflict ")).length;
	check("offline edits from both windows merged after the server came back, no new conflict copies", copiesAfter === 1);

	await sleep(3000);
	const files = d => readdirSync(join(d, "Atas")).filter(f => !f.includes("(conflict ")).sort();
	const same = JSON.stringify(files(VA)) === JSON.stringify(files(VB)) && files(VA).every(f => readVaultFile(VA, `Atas/${f}`) === readVaultFile(VB, `Atas/${f}`));
	check("final: both vaults hold identical synced notes on disk", same, files(VA).join(", "));
	await A.screenshot(join(SHOTS, "A-final.png"));
	await B.screenshot(join(SHOTS, "B-final.png"));
} catch (e) {
	check("scenario ran to the end", false, e.message);
	try {
		await A.screenshot(join(SHOTS, "A-error.png"));
		await B.screenshot(join(SHOTS, "B-error.png"));
	} catch {
		/* ignore */
	}
} finally {
	await Promise.all([A.close(), B.close()]);
	await stopServer().catch(() => undefined);
	if (xvfb) process.kill(-xvfb.pid);
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed. Screenshots: ${SHOTS}`);
process.exit(failed.length ? 1 : 0);
