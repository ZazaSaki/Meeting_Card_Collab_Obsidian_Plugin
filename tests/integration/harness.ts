// Wires the real store / mutator / sync classes to the disk-backed fake Obsidian (tests/mocks).
// By default the vault is a temp copy of tests/fixtures/vault. Set MC_TRIAL_VAULT to run against
// the trial vault instead (only paths containing "MeetingComposer-TestVault" are accepted).

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { App } from "obsidian";
import { VaultCardStore } from "../../src/store/VaultCardStore";
import { MarkdownMutator } from "../../src/sync/MarkdownMutator";
import { HeaderOps, TopicLists } from "../../src/sync/HeaderOps";
import { ChangeLog } from "../../src/sync/ChangeLog";
import { RemoteCloser } from "../../src/sync/RemoteCloser";
import { EditorProbe, PropagationMode, TicketSync, TicketSyncUi } from "../../src/sync/TicketSync";

(globalThis as any).window ??= globalThis;

export const FIXTURES = path.join(__dirname, "../fixtures/vault");

export function makeVaultDir(): string {
	const trial = process.env.MC_TRIAL_VAULT;
	if (trial) {
		if (!trial.includes("MeetingComposer-TestVault")) throw new Error("MC_TRIAL_VAULT must be the trial vault");
		return trial;
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-vault-"));
	fs.cpSync(path.join(FIXTURES, "Atas"), path.join(dir, "Atas"), { recursive: true });
	fs.cpSync(path.join(FIXTURES, "Boards"), path.join(dir, "Boards"), { recursive: true });
	return dir;
}

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export interface Harness {
	root: string;
	app: App;
	store: VaultCardStore;
	mutator: MarkdownMutator;
	headerOps: HeaderOps;
	changeLog: ChangeLog;
	ticketSync: TicketSync;
	/** what the fake editor shows: the active file and the cursor line */
	cursor: { file: string | null; line: number | null };
	/** move the fake cursor (and tell TicketSync, like the CM6 listener does) */
	moveCursor(file: string | null, line: number | null): void;
	mode: PropagationMode;
	closeKeys: { processed: Set<string>; closedBy: Set<string> };
	lists: TopicLists;
	read(p: string): string;
	write(p: string, text: string): Promise<void>;
}

export async function makeHarness(root = makeVaultDir(), ui?: TicketSyncUi): Promise<Harness> {
	const app = new App(root);
	const store = new VaultCardStore(app as any, () => ({ minutesDir: "Atas", outputDir: "Meeting_Composer_Search/" }));
	const mutator = new MarkdownMutator(app as any, store);
	const changeLog = new ChangeLog(app.vault.adapter as any, ".obsidian/plugins/meeting-composer/changelog.jsonl");
	mutator.setOperationSink(op => changeLog.record(op));
	// the trial vault has its own plugin settings (data.json); a temp copy uses the fixture's
	const dataPath = path.join(root, ".obsidian/plugins/meeting-composer/data.json");
	const trial = fs.existsSync(dataPath);
	const data = JSON.parse(fs.readFileSync(trial ? dataPath : path.join(FIXTURES, "plugin-data.json"), "utf8"));
	const h: Harness = {
		root,
		app,
		store,
		mutator,
		changeLog,
		lists: { priorityBeforeCities: data.priorityBeforeCities, cities: data.cities, priorityAfterCities: data.priorityAfterCities },
		headerOps: null as unknown as HeaderOps,
		ticketSync: null as unknown as TicketSync,
		cursor: { file: null, line: null },
		moveCursor: (file, line) => {
			h.cursor.file = file;
			h.cursor.line = line;
			h.ticketSync.cursorMoved();
		},
		mode: "auto",
		closeKeys: { processed: new Set(), closedBy: new Set() },
		read: p => fs.readFileSync(path.join(root, p), "utf8"),
		/** an external edit (like the user typing + saving): write the file and re-index it */
		write: async (p, text) => {
			fs.writeFileSync(path.join(root, p), text);
			const f = app.vault.getAbstractFileByPath(p) as any;
			app.metadataCache.trigger("changed", f, text);
			await sleep(300);
		},
	};
	h.headerOps = new HeaderOps(app as any, store, mutator, {
		getLists: () => ({ ...h.lists }),
		saveLists: async l => {
			h.lists = l;
			if (trial) fs.writeFileSync(dataPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(dataPath, "utf8")), ...l }, null, "\t"));
		},
		afterRename: async () => {},
	});
	const probe: EditorProbe = {
		activeFile: () => h.cursor.file,
		cursorLine: () => h.cursor.line,
		activeText: () => (h.cursor.file ? h.read(h.cursor.file) : null),
	};
	h.ticketSync = new TicketSync(store, mutator, () => h.mode, probe, ui);
	const closer = new RemoteCloser(store, mutator, {
		get: () => new Set(h.closeKeys.processed),
		closedBy: () => new Set(h.closeKeys.closedBy),
		add: async (keys, closing) => {
			keys.forEach(k => h.closeKeys.processed.add(k));
			closing.forEach(k => h.closeKeys.closedBy.add(k));
		},
		release: async keys => {
			keys.forEach(k => {
				h.closeKeys.processed.delete(k);
				h.closeKeys.closedBy.delete(k);
			});
		},
	});
	store.attach(() => {});
	closer.attach(() => {});
	h.ticketSync.attach(() => {});
	await store.reindexAll();
	h.ticketSync.onUpdated(); // first snapshot (Obsidian: the "updated" event after the initial scan)
	await closer.check();
	return h;
}
