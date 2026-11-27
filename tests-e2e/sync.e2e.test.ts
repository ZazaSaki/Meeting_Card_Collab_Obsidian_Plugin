// Headless end-to-end test of the sync client against a real server process, using the two trial
// vaults (~/Projects/MeetingComposer-TestVault-A and -B) as the vault folders.
//
// The server lives in its own repository (Meeting_Card_Collab_Server). Build it, then point
// MC_SERVER_DIR at that checkout (default: a sibling folder ../Meeting_Card_Collab_Server):
//
//   (cd ../Meeting_Card_Collab_Server && npm ci && npm run build:server)
//   MC_SERVER_DIR=../Meeting_Card_Collab_Server npm run test:e2e
//
// Without a built server the suite is skipped.
//
// The vault folders' Atas/, Boards/ and .trash/ are reset at the start (trial vaults only).

import "fake-indexeddb/auto";
import { ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CollabApi, HttpFn, Session, Tokens } from "../src/collab/api";
import { IdbPersistence } from "../src/collab/persistence";
import { inSyncScope, parseSharedTopicLists, TOPIC_LISTS_KEY } from "../src/collab/protocol";
import { SyncEngine } from "../src/collab/SyncEngine";
import { userColor } from "../src/collab/textMerge";
import { FsVault } from "./fsVault";

const VAULT_A = process.env.MC_VAULT_A ?? join(homedir(), "Projects", "MeetingComposer-TestVault-A");
const VAULT_B = process.env.MC_VAULT_B ?? join(homedir(), "Projects", "MeetingComposer-TestVault-B");
const SERVER_DIR = resolve(process.env.MC_SERVER_DIR ?? join(__dirname, "..", "..", "Meeting_Card_Collab_Server"));
const SERVER_JS = join(SERVER_DIR, "dist", "index.js");
const HAVE_SERVER = existsSync(SERVER_JS);

const http: HttpFn = async req => {
	const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
	const text = await res.text();
	return { status: res.status, json: text ? JSON.parse(text) : null };
};

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const addr = s.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			s.close(() => resolve(port));
		});
		s.on("error", reject);
	});
}

function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 8000, label = "condition"): Promise<number> {
	const start = Date.now();
	return new Promise((resolve, reject) => {
		const tick = async () => {
			if (await cond()) return resolve(Date.now() - start);
			if (Date.now() - start > timeoutMs) return reject(new Error(`timeout: ${label}`));
			setTimeout(tick, 10);
		};
		void tick();
	});
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function resetVault(root: string) {
	mkdirSync(root, { recursive: true });
	for (const d of ["Atas", "Boards", ".trash"]) rmSync(join(root, d), { recursive: true, force: true });
}

function conflictCopies(v: FsVault): string[] {
	return v.listFiles().filter(p => p.includes("(conflict "));
}

interface Peer {
	name: string;
	vault: FsVault;
	engine: SyncEngine;
	tokens: Tokens;
	reconciled: boolean;
}

let server: ChildProcess;
let base = "";
let wsUrl = "";
let dataDir = "";
let workspaceId = "";
const api = new CollabApi(() => base, http);
const peers: Record<"A" | "B", Peer> = {} as Record<"A" | "B", Peer>;
const conflicts: string[] = [];

function makeEngine(p: Omit<Peer, "engine">, vaultId: string): SyncEngine {
	const session = new Session(api, () => p.tokens, async t => {
		if (t) p.tokens = t;
	});
	const engine = new SyncEngine({
		wsUrl,
		workspaceId,
		getToken: () => session.accessToken(),
		user: { id: p.name, name: p.name, ...userColor(p.name) },
		vault: p.vault,
		persistence: new IdbPersistence(`mc-collab/${vaultId}/`),
		inScope: path => inSyncScope(path, "Atas"),
		isBound: () => false,
		reconciled: p.reconciled,
		markReconciled: async () => {
			(p as Peer).reconciled = true;
		},
		WebSocketPolyfill: WebSocket,
		writeDebounceMs: 30,
		onConflict: (path, copy) => conflicts.push(`${p.name}:${path}->${copy}`),
	});
	p.vault.engine = engine;
	return engine;
}

async function startPeer(key: "A" | "B") {
	const p = peers[key];
	p.engine = makeEngine(p, key);
	await p.engine.start();
	await p.engine.idle();
}

beforeAll(async () => {
	if (!HAVE_SERVER) return;
	resetVault(VAULT_A);
	resetVault(VAULT_B);
	dataDir = mkdtempSync(join(tmpdir(), "mc-e2e-"));
	const port = await freePort();
	base = `http://127.0.0.1:${port}`;
	wsUrl = `ws://127.0.0.1:${port}/collab`;
	server = spawn(process.env.MC_SERVER_NODE ?? process.env.npm_node_execpath ?? process.execPath, [SERVER_JS], {
		env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), DATA_DIR: dataDir, STORE_DEBOUNCE_MS: "100", ENV_FILE: "/nonexistent" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	server.stderr?.on("data", d => process.stderr.write(`[server] ${d}`));
	await waitFor(async () => {
		try {
			return (await fetch(base + "/health")).ok;
		} catch {
			return false;
		}
	}, 10000, "server up");

	const ana = await api.register("ana@example.com", "password-ana", "Ana");
	const ws = await api.createWorkspace(ana.accessToken, "Equipa");
	workspaceId = ws.id;
	const inv = await api.createInvite(ana.accessToken, workspaceId, "editor");
	const bruno = await api.register("bruno@example.com", "password-bruno", "Bruno", inv.code);
	expect(bruno.joined?.workspaceId).toBe(workspaceId);

	peers.A = { name: "Ana", vault: new FsVault(VAULT_A), tokens: ana, reconciled: false } as Peer;
	peers.B = { name: "Bruno", vault: new FsVault(VAULT_B), tokens: bruno, reconciled: false } as Peer;
}, 30000);

afterAll(async () => {
	if (!HAVE_SERVER) return;
	await peers.A?.engine?.stop();
	await peers.B?.engine?.stop();
	server?.kill("SIGTERM");
	await sleep(300);
	rmSync(dataDir, { recursive: true, force: true });
});

const MEETING_A = `# Aveiro
## University of Aveiro
### Prof. Silva
Confirm lab equipment budget #open-card #calling ^card-k3x9f2

Ask for the quote by Friday.

# Coimbra
## City Council
Prepare the agenda #open-card ^card-p7q2m1
`;

const RECALL_A = `# Aveiro
## University of Aveiro
### Prof. Silva
[[2026-11-20 Reunião#^card-k3x9f2|Confirm lab equipment budget]] %%recall:2026-11-26 10:15%%
- Quote received, waiting for the signature.
`;

const BOARD = JSON.stringify({
	version: 1,
	activePresetId: "v1",
	presets: [{ id: "v1", name: "Workflow", layout: "kanban", dropMode: "tag", columns: [
		{ id: "o", title: "Open", ruleType: "status", ruleValue: "open" },
		{ id: "c", title: "Calling", ruleType: "tag", ruleValue: "#calling" },
		{ id: "x", title: "Closed", ruleType: "status", ruleValue: "closed" },
	] }],
}, null, 2);

describe.skipIf(!HAVE_SERVER)("two trial vaults through the sync server", () => {
	it("first sync of vault A uploads everything", async () => {
		const A = peers.A.vault;
		A.userWrite("Atas/2026-11-20 Reunião.md", MEETING_A);
		A.userWrite("Atas/2026-11-26 Meeting.md", RECALL_A);
		A.userWrite("Boards/Ops.orgboard", BOARD);
		A.userWrite("Notes/private.md", "not synced\n");
		await startPeer("A");
		expect(peers.A.reconciled).toBe(true);
		expect(peers.A.engine.paths().sort()).toEqual(["Atas/2026-11-20 Reunião.md", "Atas/2026-11-26 Meeting.md", "Boards/Ops.orgboard"]);
		await waitFor(() => existsSync(join(dataDir, "workspaces", workspaceId, "files", "Boards", "Ops.orgboard")), 5000, "mirror");
		expect(existsSync(join(dataDir, "workspaces", workspaceId, "files", "Notes"))).toBe(false);
	});

	it("first sync of vault B downloads, uploads and keeps a conflict copy (never overwrites, never deletes)", async () => {
		const B = peers.B.vault;
		B.userWrite("Atas/2026-11-26 Meeting.md", "# Coimbra\nBruno's own notes\n");
		B.userWrite("Atas/2026-11-25 Bruno only.md", "# Porto\nOnly in B\n");
		await startPeer("B");
		expect(peers.B.reconciled).toBe(true);
		expect(B.userRead("Atas/2026-11-20 Reunião.md")).toBe(MEETING_A);
		expect(B.userRead("Atas/2026-11-26 Meeting.md")).toBe(RECALL_A);
		expect(B.userRead("Boards/Ops.orgboard")).toBe(BOARD);
		const copies = conflictCopies(B);
		expect(copies).toHaveLength(1);
		expect(B.userRead(copies[0])).toBe("# Coimbra\nBruno's own notes\n");
		expect(conflicts.some(c => c.startsWith("Bruno:Atas/2026-11-26 Meeting.md"))).toBe(true);
		// A receives B's new file through the tree
		await waitFor(() => peers.A.vault.userRead("Atas/2026-11-25 Bruno only.md") === "# Porto\nOnly in B\n", 5000, "A gets B-only file");
		// the conflict copy stays local
		expect(peers.A.vault.listFiles().some(p => p.includes("(conflict "))).toBe(false);
	});

	it("an edit in A shows up in B within a fraction of a second", async () => {
		const path = "Atas/2026-11-26 Meeting.md";
		const latencies: number[] = [];
		let text = peers.A.vault.userRead(path) as string;
		for (const word of ["Signed", " today", "."]) {
			text = text.replace(/\n$/, word + "\n");
			peers.A.vault.userWrite(path, text);
			const expected = text;
			latencies.push(await waitFor(() => peers.B.vault.userRead(path) === expected, 3000, "B sees A's edit"));
		}
		console.log(`A -> B disk latency (ms, incl. 30 ms write debounce): ${latencies.join(", ")}`);
		expect(Math.max(...latencies)).toBeLessThan(1500);
	});

	it("concurrent typing in the same paragraph converges identically (editor-level, character by character)", async () => {
		const path = "Atas/2026-11-20 Reunião.md";
		const ya = peers.A.engine.getFile(path)!.text;
		const yb = peers.B.engine.getFile(path)!.text;
		expect(ya.toString().indexOf("Ask for the quote")).toBeGreaterThan(0);
		const wordA = "[Ana typing here] ";
		const wordB = "[Bruno too] ";
		// interleave keystrokes on both sides without waiting for the network; each side types
		// right before its anchor, so its own letters come out in order
		for (let i = 0; i < Math.max(wordA.length, wordB.length); i++) {
			if (i < wordA.length) ya.insert(ya.toString().indexOf("Ask for the quote"), wordA[i]);
			if (i < wordB.length) yb.insert(yb.toString().indexOf("by Friday"), wordB[i]);
			if (i % 4 === 0) await sleep(3);
		}
		await waitFor(() => ya.toString() === yb.toString() && ya.toString().includes(wordA) && ya.toString().includes(wordB), 5000, "Y convergence");
		await waitFor(() => peers.A.vault.userRead(path) === ya.toString() && peers.B.vault.userRead(path) === yb.toString(), 5000, "disks converge");
		expect(peers.A.vault.userRead(path)).toBe(peers.B.vault.userRead(path));
		expect(ya.toString()).toContain("[Ana typing here] Ask for the quote [Bruno too] by Friday.");
	});

	it("offline: B disconnects, both edit, B reconnects — both converge, nothing lost, no conflict copies", async () => {
		const path = "Atas/2026-11-20 Reunião.md";
		const before = conflictCopies(peers.B.vault).length + conflictCopies(peers.A.vault).length;
		const socketB = (peers.B.engine as unknown as { socket: { disconnect(): void; connect(): Promise<unknown>; shouldConnect: boolean } }).socket;
		socketB.disconnect();
		await sleep(200);
		const a = (peers.A.vault.userRead(path) as string).replace("Prepare the agenda", "Prepare the agenda (Ana: draft sent)");
		peers.A.vault.userWrite(path, a);
		const b = (peers.B.vault.userRead(path) as string).replace("Ask for the quote", "Ask Bruno's contact for the quote");
		peers.B.vault.userWrite(path, b);
		await sleep(400);
		expect(peers.A.vault.userRead(path)).not.toContain("Bruno's contact");
		console.log("B status while offline:", JSON.stringify(peers.B.engine.status()), "B has edit in Y:", peers.B.engine.getFile(path)!.text.toString().includes("Bruno's contact"));
		expect(peers.B.engine.getFile(path)!.text.toString()).toContain("Bruno's contact");
		void socketB.connect();
		await waitFor(() => {
			const ta = peers.A.vault.userRead(path) ?? "";
			return ta === peers.B.vault.userRead(path) && ta.includes("Ana: draft sent") && ta.includes("Bruno's contact");
		}, 10000, "offline edits merge");
		const after = conflictCopies(peers.B.vault).length + conflictCopies(peers.A.vault).length;
		expect(after).toBe(before);
	});

	it("restart: B is closed, its note edited on disk, A edits elsewhere — B merges on start-up without conflicts", async () => {
		const path = "Atas/2026-11-26 Meeting.md";
		await peers.B.engine.stop();
		peers.B.vault.engine = null;
		const b = (peers.B.vault.userRead(path) as string).replace("- Quote received", "- Quote received (checked by Bruno)");
		peers.B.vault.userWrite(path, b); // e.g. edited with another editor while Obsidian was closed
		const a = (peers.A.vault.userRead(path) as string) + "\n## Next steps\nCall the supplier\n";
		peers.A.vault.userWrite(path, a);
		await sleep(400);
		const copiesBefore = conflictCopies(peers.B.vault).length;
		await startPeer("B");
		await waitFor(() => {
			const ta = peers.A.vault.userRead(path) ?? "";
			return ta === peers.B.vault.userRead(path) && ta.includes("checked by Bruno") && ta.includes("Call the supplier");
		}, 10000, "restart merge");
		expect(conflictCopies(peers.B.vault).length).toBe(copiesBefore);
	});

	it("renames and deletes propagate after the first sync (deletes go to .trash)", async () => {
		await peers.A.vault.userRename("Atas/2026-11-25 Bruno only.md", "Atas/2026-11-25 Porto.md");
		await waitFor(() => peers.B.vault.exists("Atas/2026-11-25 Porto.md") && !peers.B.vault.exists("Atas/2026-11-25 Bruno only.md"), 8000, "rename reaches B");
		expect(peers.B.vault.userRead("Atas/2026-11-25 Porto.md")).toBe("# Porto\nOnly in B\n");
		await sleep(300);
		expect(peers.A.vault.userRead("Atas/2026-11-25 Porto.md")).toBe("# Porto\nOnly in B\n");

		await peers.B.vault.userDelete("Atas/2026-11-25 Porto.md");
		await waitFor(() => !peers.A.vault.exists("Atas/2026-11-25 Porto.md"), 8000, "delete reaches A");
		expect(existsSync(join(VAULT_A, ".trash", "Atas", "2026-11-25 Porto.md"))).toBe(true);
	});

	it("a new note created in B appears in A", async () => {
		peers.B.vault.userWrite("Atas/2026-11-27 Meeting.md", "# Aveiro\nNew meeting #open-card ^card-new001\n");
		await waitFor(() => peers.A.vault.userRead("Atas/2026-11-27 Meeting.md") === "# Aveiro\nNew meeting #open-card ^card-new001\n", 8000, "new file reaches A");
	});

	it("workspace settings (topic ordering) set in A reach B, and B's later change reaches A", async () => {
		const lists = { priorityBeforeCities: ["Board"], cities: ["Lisboa", "Porto"], priorityAfterCities: ["Youth"], updatedAt: 1, by: "Ana" };
		peers.A.engine.setShared(TOPIC_LISTS_KEY, lists);
		await waitFor(() => JSON.stringify(parseSharedTopicLists(peers.B.engine.getShared(TOPIC_LISTS_KEY))) === JSON.stringify(lists), 8000, "lists reach B");
		const next = { ...lists, cities: ["Porto", "Lisboa", "Faro"], updatedAt: 2, by: "Bruno" };
		peers.B.engine.setShared(TOPIC_LISTS_KEY, next);
		await waitFor(() => JSON.stringify(parseSharedTopicLists(peers.A.engine.getShared(TOPIC_LISTS_KEY))) === JSON.stringify(next), 8000, "change reaches A");
	});

	it("authorship: text typed in A is local in A and remote in B", async () => {
		const path = "Atas/2026-11-27 Meeting.md";
		const off = (peers.A.vault.userRead(path) as string).indexOf("#open-card");
		expect(peers.B.engine.authorOf(path, off)).toBe("local");
		expect(peers.A.engine.authorOf(path, off)).toBe("remote");
	});

	it("binding an editor that has not loaded the note yet (empty) never changes the shared text", async () => {
		const path = "Atas/2026-11-27 Meeting.md";
		const fs = peers.A.engine.getFile(path)!;
		const before = fs.text.toString();
		expect(peers.A.engine.prepareBind(path, "")).toBe(before);
		expect(fs.text.toString()).toBe(before);
		expect(conflictCopies(peers.A.vault)).toHaveLength(0);
	});

	it("the server mirror parses to the same cards as vault A", async () => {
		await sleep(600);
		const { buildSnapshot } = await import(join(SERVER_DIR, "src", "snapshot.ts"));
		const fromVault = (v: FsVault) => buildSnapshot(v.listFiles().filter(p => inSyncScope(p, "Atas")).map(p => ({ path: p, text: v.userRead(p) ?? "", mtime: 0 })));
		const snapRes = await fetch(`${base}/workspaces/${workspaceId}/snapshot`, { headers: { Authorization: `Bearer ${peers.A.tokens.accessToken}` } });
		const snap = await snapRes.json();
		const local = fromVault(peers.A.vault);
		const key = (cards: { id: string; title: string; status: string; tags: string[]; recalls: unknown[] }[]) =>
			cards.map(c => `${c.id}|${c.title}|${c.status}|${c.tags.join(",")}|${c.recalls.length}`).sort();
		expect(key(snap.cards)).toEqual(key(local.cards));
		expect(snap.boards.map((b: { path: string; ok: boolean }) => `${b.path}:${b.ok}`)).toEqual(["Boards/Ops.orgboard:true"]);
		const budget = snap.cards.find((c: { id: string }) => c.id === "card-k3x9f2");
		expect(budget.recalls).toHaveLength(1);
	});

	it("final state: both vaults hold identical synced files", async () => {
		await sleep(500);
		const list = (v: FsVault) => v.listFiles().filter(p => inSyncScope(p, "Atas"));
		expect(list(peers.A.vault)).toEqual(list(peers.B.vault));
		for (const p of list(peers.A.vault)) expect(peers.A.vault.userRead(p)).toBe(peers.B.vault.userRead(p));
		console.log("vault A:", readdirSync(join(VAULT_A, "Atas")).join(", "));
		console.log("vault B:", readdirSync(join(VAULT_B, "Atas")).join(", "));
	});
});
