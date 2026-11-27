// Sync engine: keeps the synced files of a vault and the workspace's Y.Docs equal.
// No Obsidian imports — the plugin passes an Obsidian VaultAdapter, tests pass a file-system one.
//
//  * One Y.Doc per file (Y.Text "content") + one tree doc (Y.Map path -> TreeEntry).
//  * Open editors are bound to the Y.Text by the editor binding (the editor is then the source of
//    truth and Obsidian saves it); closed files are written to disk here (debounced), and local disk
//    changes are diffed into the Y.Text.
//  * Each doc is persisted in IndexedDB (y-indexeddb) with the last synced text ("base"), so offline
//    edits survive restarts and disk edits made while Obsidian was closed merge on start-up.
//  * First sync of a vault (reconcile): never overwrite silently, never delete.

import * as Y from "yjs";
import { HocuspocusProvider, HocuspocusProviderWebsocket, WebSocketStatus } from "@hocuspocus/provider";
import { minimalChange } from "../core/diff";
import { conflictCopyPath, fileDocName, SETTINGS_FIELD, TEXT_FIELD, TreeEntry, treeDocName, TREE_FIELD } from "./protocol";
import { rebase3 } from "./textMerge";

export interface VaultAdapter {
	/** every file path in the vault (the engine filters by scope) */
	listFiles(): string[];
	read(path: string): Promise<string | null>;
	/** create (with parent folders) or overwrite */
	write(path: string, text: string): Promise<void>;
	exists(path: string): boolean;
	/** move to the vault's .trash (recoverable) */
	trash(path: string): Promise<void>;
	rename(from: string, to: string): Promise<void>;
}

export interface DocStore {
	getBase(): Promise<string | null>;
	setBase(text: string): Promise<void>;
	getClients(): Promise<number[]>;
	setClients(ids: number[]): Promise<void>;
	destroy(): void;
}

export interface DocPersistence {
	/** Attach local persistence to `doc` and resolve once the stored state is loaded into it. */
	open(name: string, doc: Y.Doc): Promise<DocStore>;
}

export interface LocalUser {
	id: string;
	name: string;
	color: string;
	colorLight: string;
}

export type EngineState = "connecting" | "reconciling" | "online" | "offline" | "error" | "stopped";

export interface EngineStatus {
	state: EngineState;
	message?: string;
	/** distinct users connected to the workspace (including this one) */
	online: string[];
	files: number;
	/** local changes not yet acknowledged by the server */
	pending: number;
}

export interface EngineOptions {
	wsUrl: string;
	workspaceId: string;
	getToken: () => Promise<string>;
	user: LocalUser;
	vault: VaultAdapter;
	persistence: DocPersistence;
	inScope: (path: string) => boolean;
	/** true when this file is bound to an open editor (the editor binding then owns the text) */
	isBound: (path: string) => boolean;
	reconciled: boolean;
	markReconciled: () => Promise<void>;
	WebSocketPolyfill?: unknown;
	now?: () => Date;
	writeDebounceMs?: number;
	log?: (msg: string) => void;
	onStatus?: (s: EngineStatus) => void;
	onFileReady?: (path: string) => void;
	onFileClosed?: (path: string) => void;
	onConflict?: (path: string, copyPath: string) => void;
	onRemoteTreeChange?: (kind: "deleted" | "renamed" | "created", path: string, to?: string) => void;
	/** a collaborator changed a workspace-wide setting (SETTINGS_FIELD) */
	onSharedChange?: (key: string, value: unknown) => void;
	/** the workspace tree doc (with the shared settings) is in sync with the server; fires on every (re)connect */
	onSharedReady?: () => void;
}

/** Transaction origins used by the engine (everything else on a file doc is the provider = remote). */
export const ORIGIN_DISK = { origin: "mc-disk" };
export const ORIGIN_TREE = { origin: "mc-tree" };
export const ORIGIN_SETTINGS = { origin: "mc-settings" };

export class FileSync {
	readonly doc = new Y.Doc();
	readonly text: Y.Text;
	provider: HocuspocusProvider | null = null;
	store: DocStore | null = null;
	ready = false;
	destroyed = false;
	base: string | null = null;
	lastWritten: string | null = null;
	dirty = false;
	writeTimer: number | null = null;
	baseTimer: number | null = null;
	clients = new Set<number>();
	private queue: Promise<unknown> = Promise.resolve();
	private readyWaiters: (() => void)[] = [];

	constructor(readonly path: string, readonly name: string) {
		this.text = this.doc.getText(TEXT_FIELD);
	}

	/** Serialize async work on this file. */
	run<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.queue.then(fn, fn);
		this.queue = next.catch(() => undefined);
		return next;
	}

	markReady(): void {
		this.ready = true;
		this.readyWaiters.splice(0).forEach(r => r());
	}

	whenReady(): Promise<void> {
		return this.ready ? Promise.resolve() : new Promise(r => this.readyWaiters.push(r));
	}

	get awareness() {
		return this.provider?.awareness ?? null;
	}
}

const MAX_PARALLEL_OPEN = 6;

export class SyncEngine {
	private socket: HocuspocusProviderWebsocket | null = null;
	private treeDoc = new Y.Doc();
	private tree: Y.Map<TreeEntry> = this.treeDoc.getMap<TreeEntry>(TREE_FIELD);
	private shared: Y.Map<unknown> = this.treeDoc.getMap<unknown>(SETTINGS_FIELD);
	private treeProvider: HocuspocusProvider | null = null;
	private treeStore: DocStore | null = null;
	private files = new Map<string, FileSync>();
	private opening = new Map<string, Promise<FileSync | null>>();
	private expectDelete = new Set<string>();
	private expectRename = new Set<string>();
	private reconciled: boolean;
	private started = false;
	private stopped = false;
	private state: EngineState = "connecting";
	private message: string | undefined;
	private statusTimer: number | null = null;
	private readonly now: () => Date;
	private readonly log: (msg: string) => void;

	constructor(private o: EngineOptions) {
		this.reconciled = o.reconciled;
		this.now = o.now ?? (() => new Date());
		this.log = o.log ?? (() => {});
	}

	// ---------- lifecycle ----------

	async start(): Promise<void> {
		const o = this.o;
		this.socket = new HocuspocusProviderWebsocket({
			url: o.wsUrl,
			WebSocketPolyfill: o.WebSocketPolyfill,
			delay: 1000,
			minDelay: 500,
			maxDelay: 15000,
			maxAttempts: 0,
		});
		this.socket.on("status", ({ status }: { status: string }) => {
			if (this.state === "error" && status !== "connected") return;
			if (status === "connected") this.setState(this.reconciled ? "online" : "reconciling");
			else if (status === "disconnected") this.setState("offline");
			else if (status === "connecting" && this.state !== "offline") this.setState("connecting");
		});

		this.treeStore = await o.persistence.open(treeDocName(o.workspaceId), this.treeDoc);
		this.treeProvider = this.makeProvider(treeDocName(o.workspaceId), this.treeDoc);
		this.treeProvider.awareness?.setLocalStateField("user", o.user);
		this.treeProvider.awareness?.on("change", () => this.emitStatus());
		this.tree.observe((ev, tr) => this.onTreeChange(ev, tr));
		this.shared.observe((ev, tr) => {
			if (this.stopped || tr.origin !== this.treeProvider) return; // only collaborators' changes
			ev.keysChanged.forEach(k => this.o.onSharedChange?.(String(k), this.shared.get(String(k))));
		});
		this.treeProvider.on("synced", () => {
			if (!this.stopped) this.o.onSharedReady?.();
		});

		if (!this.reconciled) {
			this.setState("reconciling");
			await this.waitSynced(this.treeProvider);
			if (this.stopped) return;
			await this.openAll();
			if (this.stopped) return;
			this.reconciled = true;
			await o.markReconciled();
			this.log("initial reconcile done");
		} else {
			// local-first: known docs open from IndexedDB even when offline
			void this.openAll();
		}
		this.started = true;
		this.setState(this.socket.status === WebSocketStatus.Connected ? "online" : this.state === "reconciling" ? "online" : this.state);
	}

	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		const all = [...this.files.values()];
		await Promise.all(all.map(fs => (fs.writeTimer ? fs.run(() => this.flushWrite(fs)) : Promise.resolve())));
		for (const fs of all) await this.flushBase(fs);
		for (const fs of all) this.close(fs, false);
		this.treeProvider?.destroy();
		this.treeStore?.destroy();
		this.treeDoc.destroy();
		this.socket?.destroy();
		this.setState("stopped");
	}

	/** Resolves when every file opened so far is ready (tests, status). */
	async idle(): Promise<void> {
		await Promise.all([...this.opening.values()]);
		await Promise.all([...this.files.values()].map(f => f.whenReady()));
	}

	isReconciled(): boolean {
		return this.reconciled;
	}

	getFile(path: string): FileSync | undefined {
		return this.files.get(path);
	}

	paths(): string[] {
		return [...this.files.keys()];
	}

	status(): EngineStatus {
		const online = new Set<string>();
		this.treeProvider?.awareness?.getStates().forEach(s => {
			const u = (s as { user?: LocalUser }).user;
			if (u?.name) online.add(u.name);
		});
		let pending = 0;
		this.files.forEach(f => (pending += f.provider?.unsyncedChanges ?? 0));
		pending += this.treeProvider?.unsyncedChanges ?? 0;
		return { state: this.state, message: this.message, online: [...online].sort(), files: this.files.size, pending };
	}

	private setState(state: EngineState, message?: string): void {
		this.state = state;
		this.message = message;
		this.emitStatus();
	}

	private emitStatus(): void {
		if (this.statusTimer) return;
		this.statusTimer = window.setTimeout(() => {
			this.statusTimer = null;
			this.o.onStatus?.(this.status());
		}, 50);
	}

	private makeProvider(name: string, doc: Y.Doc): HocuspocusProvider {
		const p = new HocuspocusProvider({
			websocketProvider: this.socket as HocuspocusProviderWebsocket,
			name,
			document: doc,
			token: () => this.o.getToken(),
			onAuthenticationFailed: ({ reason }) => {
				this.log(`authentication failed for ${name}: ${reason}`);
				this.setState("error", reason);
			},
			onUnsyncedChanges: () => this.emitStatus(),
		});
		p.attach();
		return p;
	}

	private waitSynced(p: HocuspocusProvider): Promise<void> {
		if (p.isSynced) return Promise.resolve();
		return new Promise(resolve => {
			const done = () => {
				p.off("synced", done);
				window.clearInterval(timer);
				resolve();
			};
			// also poll so stop() can end the wait
			const timer = window.setInterval(() => {
				if (p.isSynced || this.stopped) done();
			}, 200);
			p.on("synced", done);
		});
	}

	// ---------- opening files ----------

	private async openAll(): Promise<void> {
		const paths = new Set<string>();
		for (const p of this.o.vault.listFiles()) if (this.o.inScope(p)) paths.add(p);
		this.tree.forEach((entry, p) => {
			if (!entry.deleted && this.o.inScope(p)) paths.add(p);
		});
		const list = [...paths].sort();
		let i = 0;
		const worker = async () => {
			while (i < list.length && !this.stopped) {
				const p = list[i++];
				try {
					await this.ensureOpen(p);
				} catch (e) {
					this.log(`could not open ${p}: ${(e as Error).message}`);
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_OPEN, list.length) }, worker));
		this.emitStatus();
	}

	ensureOpen(path: string): Promise<FileSync | null> {
		const existing = this.files.get(path);
		if (existing) return Promise.resolve(existing);
		const pending = this.opening.get(path);
		if (pending) return pending;
		const p = this.openFile(path).finally(() => this.opening.delete(path));
		this.opening.set(path, p);
		return p;
	}

	private async openFile(path: string): Promise<FileSync | null> {
		if (this.stopped) return null;
		const fs = new FileSync(path, fileDocName(this.o.workspaceId, path));
		fs.store = await this.o.persistence.open(fs.name, fs.doc);
		this.files.set(path, fs);
		await this.registerClient(fs);
		fs.doc.on("afterTransaction", (tr: Y.Transaction) => this.onDocTransaction(fs, tr));
		const base = await fs.store.getBase();
		const known = base !== null;
		fs.base = base;

		if (known) {
			await fs.run(() => this.mergeOnOpen(fs, base));
			fs.provider = this.makeProvider(fs.name, fs.doc);
			fs.provider.awareness?.setLocalState(null);
		} else {
			fs.provider = this.makeProvider(fs.name, fs.doc);
			fs.provider.awareness?.setLocalState(null);
			await this.waitSynced(fs.provider);
			if (fs.destroyed || this.stopped) return null;
			const keep = await fs.run(() => this.decideFresh(fs));
			if (!keep) {
				this.close(fs, true);
				return null;
			}
		}
		if (fs.destroyed) return null;
		fs.markReady();
		this.o.onFileReady?.(path);
		this.emitStatus();
		if (fs.dirty) {
			fs.dirty = false;
			void this.onLocalModify(path);
		}
		return fs;
	}

	/** Remember this session's Yjs client id for the doc (authorship of text typed in this vault). */
	private async registerClient(fs: FileSync): Promise<void> {
		const ids = (await fs.store?.getClients()) ?? [];
		ids.forEach(id => fs.clients.add(id));
		fs.clients.add(fs.doc.clientID);
		await fs.store?.setClients([...fs.clients].slice(-200));
	}

	/** A doc this vault synced before: reconcile disk (possibly edited while Obsidian was closed) with the stored Y state. */
	private async mergeOnOpen(fs: FileSync, base: string | null): Promise<void> {
		const disk = await this.o.vault.read(fs.path);
		const y = fs.text.toJSON();
		const entry = this.tree.get(fs.path);
		if (disk === null) {
			// missing locally while the tree still lists it: restore (safe default, never propagate)
			if (!entry?.deleted) await this.writeDisk(fs, y);
			return;
		}
		if (entry?.deleted || !entry) this.treeSet(fs.path, { updatedAt: Date.now(), by: this.o.user.name });
		if (disk === y) return this.setBase(fs, y);
		if (disk === base) return this.writeDisk(fs, y);
		if (y === base) {
			this.setText(fs, disk);
			return this.setBase(fs, disk);
		}
		await this.mergeDisk(fs, disk);
	}

	/** First time this vault sees the doc (it is synced with the server now). Returns false when there is nothing to keep open. */
	private async decideFresh(fs: FileSync): Promise<boolean> {
		const disk = await this.o.vault.read(fs.path);
		const entry = this.tree.get(fs.path);
		const server = fs.text.toJSON();
		const serverLive = entry ? !entry.deleted : server.length > 0;
		if (disk === null) {
			if (!serverLive) return false;
			await this.writeDisk(fs, server);
			if (!entry) this.treeSet(fs.path, { updatedAt: Date.now(), by: this.o.user.name });
			return true;
		}
		if (!serverLive) {
			// upload (also brings back a path deleted earlier: never lose a local file)
			this.setText(fs, disk);
			this.treeSet(fs.path, { updatedAt: Date.now(), by: this.o.user.name });
			await this.setBase(fs, disk);
			return true;
		}
		if (!entry) this.treeSet(fs.path, { updatedAt: Date.now(), by: this.o.user.name });
		if (disk === server) {
			await this.setBase(fs, disk);
			return true;
		}
		// both exist and differ: the server version wins, the local text is kept as a conflict copy
		const copy = conflictCopyPath(fs.path, this.now(), p => this.o.vault.exists(p));
		await this.o.vault.write(copy, disk);
		await this.writeDisk(fs, server);
		this.log(`conflict: ${fs.path} differs from the server; local version saved as ${copy}`);
		this.o.onConflict?.(fs.path, copy);
		return true;
	}

	// ---------- Y <-> disk ----------

	/** Replace the Y.Text content with `target` using one minimal change (local disk origin). */
	private setText(fs: FileSync, target: string): void {
		const change = minimalChange(fs.text.toJSON(), target);
		if (!change) return;
		fs.doc.transact(() => {
			if (change.end > change.start) fs.text.delete(change.start, change.end - change.start);
			if (change.insert) fs.text.insert(change.start, change.insert);
		}, ORIGIN_DISK);
	}

	private async setBase(fs: FileSync, text: string): Promise<void> {
		fs.base = text;
		if (fs.baseTimer) window.clearTimeout(fs.baseTimer);
		fs.baseTimer = window.setTimeout(() => {
			fs.baseTimer = null;
			if (!fs.destroyed) void fs.store?.setBase(text);
		}, 300);
	}

	private async flushBase(fs: FileSync): Promise<void> {
		if (fs.baseTimer) {
			window.clearTimeout(fs.baseTimer);
			fs.baseTimer = null;
			if (fs.base !== null) await fs.store?.setBase(fs.base);
		}
	}

	private async writeDisk(fs: FileSync, text: string): Promise<void> {
		fs.lastWritten = text;
		await this.o.vault.write(fs.path, text);
		await this.setBase(fs, text);
	}

	/** Disk differs from both base and Y: three-way merge, or keep Y and save the disk text as a conflict copy. */
	private async mergeDisk(fs: FileSync, disk: string): Promise<void> {
		const y = fs.text.toJSON();
		const merged = rebase3(fs.base ?? y, disk, y);
		if (merged !== null) {
			this.setText(fs, merged);
			if (merged !== disk) await this.writeDisk(fs, merged);
			else await this.setBase(fs, merged);
			return;
		}
		const copy = conflictCopyPath(fs.path, this.now(), p => this.o.vault.exists(p));
		await this.o.vault.write(copy, disk);
		await this.writeDisk(fs, y);
		this.log(`conflict: ${fs.path} was changed on disk and remotely in the same place; disk version saved as ${copy}`);
		this.o.onConflict?.(fs.path, copy);
	}

	private onDocTransaction(fs: FileSync, tr: Y.Transaction): void {
		const changed: Map<unknown, unknown> = tr.changed;
		if (!fs.ready || fs.destroyed || tr.origin !== fs.provider || !changed.has(fs.text)) return;
		this.scheduleWrite(fs);
	}

	private scheduleWrite(fs: FileSync): void {
		if (this.o.isBound(fs.path)) return;
		if (fs.writeTimer) window.clearTimeout(fs.writeTimer);
		fs.writeTimer = window.setTimeout(() => {
			fs.writeTimer = null;
			void fs.run(() => this.flushWrite(fs));
		}, this.o.writeDebounceMs ?? 300);
	}

	private async flushWrite(fs: FileSync): Promise<void> {
		if (fs.writeTimer) {
			window.clearTimeout(fs.writeTimer);
			fs.writeTimer = null;
		}
		if (fs.destroyed || this.o.isBound(fs.path)) return;
		const y = fs.text.toJSON();
		const disk = await this.o.vault.read(fs.path);
		if (disk === null) return; // deleted or renamed locally: never re-create it here
		if (disk === y) return this.setBase(fs, y);
		if (fs.base !== null && disk !== fs.base && disk !== fs.lastWritten) {
			// a local disk edit has not been merged yet: merge instead of overwriting it
			return this.mergeDisk(fs, disk);
		}
		await this.writeDisk(fs, y);
	}

	/** Write pending remote changes of one file now (e.g. before an editor binds to it). */
	async flush(path: string): Promise<void> {
		const fs = this.files.get(path);
		if (fs?.writeTimer) await fs.run(() => this.flushWrite(fs));
	}

	/**
	 * Called right before an editor is bound to the file: merges what the editor shows with the
	 * shared text and returns the text the editor must show (synchronous, so no keystroke slips in).
	 */
	prepareBind(path: string, editorText: string): string | null {
		const fs = this.files.get(path);
		if (!fs || !fs.ready || fs.destroyed) return null;
		if (fs.writeTimer) {
			window.clearTimeout(fs.writeTimer);
			fs.writeTimer = null;
		}
		const y = fs.text.toJSON();
		if (editorText === y) return y;
		const base = fs.base ?? y;
		if (editorText === base) return y; // only remote changes the editor has not seen
		if (y === base && !(editorText === "" && y !== "")) {
			this.setText(fs, editorText); // only local typing that is not in Y yet
			return editorText;
		}
		if (editorText === "" && y !== "") return y; // an editor that has not loaded the note yet
		const merged = rebase3(base, editorText, y);
		if (merged !== null) {
			this.setText(fs, merged);
			return merged;
		}
		const copy = conflictCopyPath(fs.path, this.now(), p => this.o.vault.exists(p));
		void this.o.vault.write(copy, editorText);
		this.log(`conflict: editor text of ${fs.path} could not be merged; saved as ${copy}`);
		this.o.onConflict?.(fs.path, copy);
		return y;
	}

	/** The editor binding was removed: make sure the disk ends up with the shared text. */
	onUnbound(path: string): void {
		const fs = this.files.get(path);
		if (!fs || fs.destroyed) return;
		if (fs.writeTimer) window.clearTimeout(fs.writeTimer);
		// give Obsidian time to save the closing editor first
		fs.writeTimer = window.setTimeout(() => {
			fs.writeTimer = null;
			void fs.run(() => this.flushWrite(fs));
		}, 1500);
	}

	// ---------- local vault events ----------

	async onLocalModify(path: string): Promise<void> {
		if (this.stopped || !this.o.inScope(path)) return;
		const fs = this.files.get(path);
		if (!fs) {
			if (this.started || this.opening.size) await this.ensureOpen(path);
			return;
		}
		if (!fs.ready) {
			fs.dirty = true;
			return;
		}
		await fs.run(async () => {
			if (fs.destroyed) return;
			const disk = await this.o.vault.read(path);
			if (disk === null) return;
			const y = fs.text.toJSON();
			if (disk === y) return this.setBase(fs, disk);
			// bound to an editor: what Obsidian saved came from the editor, which is already in Y
			if (this.o.isBound(path)) return this.setBase(fs, disk);
			if (disk === fs.lastWritten) return; // our own write, a newer one is pending
			if (y === fs.base) {
				this.setText(fs, disk);
				return this.setBase(fs, disk);
			}
			await this.mergeDisk(fs, disk);
		});
	}

	onLocalCreate(path: string): Promise<void> {
		return this.onLocalModify(path);
	}

	async onLocalDelete(path: string): Promise<void> {
		if (this.expectDelete.delete(path)) return;
		const fs = this.files.get(path);
		if (!fs && !this.tree.has(path)) return;
		if (fs) this.close(fs, false);
		if (!this.reconciled) return; // never delete during the first sync
		const entry = this.tree.get(path);
		if (entry && !entry.deleted) this.treeSet(path, { deleted: true, updatedAt: Date.now(), by: this.o.user.name });
	}

	async onLocalRename(from: string, to: string): Promise<void> {
		if (this.expectRename.delete(from)) return;
		const fromIn = this.o.inScope(from) && (this.files.has(from) || this.tree.has(from));
		const toIn = this.o.inScope(to);
		const old = this.files.get(from);
		if (old) this.close(old, false);
		// the new path is uploaded first, then the old one is marked renamed (receivers then find the content)
		if (toIn) await this.ensureOpen(to);
		if (fromIn && this.reconciled) {
			const entry = this.tree.get(from);
			if (entry && !entry.deleted) {
				this.treeSet(from, { deleted: true, renamedTo: toIn ? to : undefined, updatedAt: Date.now(), by: this.o.user.name });
			}
		}
	}

	// ---------- tree ----------

	private treeSet(path: string, entry: TreeEntry): void {
		const clean: TreeEntry = { updatedAt: entry.updatedAt };
		if (entry.deleted) clean.deleted = true;
		if (entry.renamedTo) clean.renamedTo = entry.renamedTo;
		if (entry.by) clean.by = entry.by;
		this.treeDoc.transact(() => this.tree.set(path, clean), ORIGIN_TREE);
	}

	/** A workspace-wide setting (shared with every member through the tree doc). */
	getShared(key: string): unknown {
		return this.shared.get(key);
	}

	setShared(key: string, value: unknown): void {
		this.treeDoc.transact(() => this.shared.set(key, value), ORIGIN_SETTINGS);
	}

	private onTreeChange(ev: Y.YMapEvent<TreeEntry>, tr: Y.Transaction): void {
		if (tr.origin === ORIGIN_TREE || this.stopped) return;
		if (tr.origin !== this.treeProvider) return; // IndexedDB load etc.
		const keys = Array.from(ev.keysChanged, k => String(k));
		// renames first, so the new path is not downloaded as a second copy
		keys.sort((a, b) => Number(!!this.tree.get(b)?.renamedTo) - Number(!!this.tree.get(a)?.renamedTo));
		for (const path of keys) {
			const entry = this.tree.get(path);
			if (!entry || !this.o.inScope(path)) continue;
			if (entry.deleted) {
				if (this.reconciled) void this.applyRemoteDelete(path, entry);
			} else if (!this.files.has(path) && !this.opening.has(path)) {
				const existed = this.o.vault.exists(path);
				void this.ensureOpen(path).then(fs => {
					if (fs && !existed) this.o.onRemoteTreeChange?.("created", path);
				});
			}
		}
	}

	private async applyRemoteDelete(path: string, entry: TreeEntry): Promise<void> {
		const fs = this.files.get(path);
		const work = async () => {
			if (fs) {
				await this.flushWrite(fs);
				this.close(fs, false);
			}
			if (!this.o.vault.exists(path)) return;
			const to = entry.renamedTo;
			if (to && this.o.inScope(to) && !this.o.vault.exists(to)) {
				this.expectRename.add(path);
				try {
					await this.o.vault.rename(path, to);
				} finally {
					window.setTimeout(() => this.expectRename.delete(path), 2000);
				}
				await this.ensureOpen(to);
				this.o.onRemoteTreeChange?.("renamed", path, to);
				return;
			}
			this.expectDelete.add(path);
			try {
				await this.o.vault.trash(path);
			} finally {
				window.setTimeout(() => this.expectDelete.delete(path), 2000);
			}
			this.o.onRemoteTreeChange?.("deleted", path);
		};
		await (fs ? fs.run(work) : work());
	}

	private close(fs: FileSync, forget: boolean): void {
		if (fs.destroyed) return;
		fs.destroyed = true;
		if (fs.writeTimer) window.clearTimeout(fs.writeTimer);
		if (fs.baseTimer) {
			window.clearTimeout(fs.baseTimer);
			if (!forget && fs.base !== null) void fs.store?.setBase(fs.base);
		}
		this.files.delete(fs.path);
		this.o.onFileClosed?.(fs.path);
		fs.provider?.destroy();
		fs.store?.destroy();
		fs.doc.destroy();
		this.emitStatus();
	}

	// ---------- authorship (local user vs collaborators) ----------

	/**
	 * Who typed the character at `offset` of the file's current text: "local" (any session of this
	 * vault), "remote" (a collaborator), or null when the file is not synced / offset out of range.
	 */
	authorOf(path: string, offset: number): "local" | "remote" | null {
		const fs = this.files.get(path);
		if (!fs || !fs.ready || offset < 0 || offset >= fs.text.length) return null;
		const rel = Y.createRelativePositionFromTypeIndex(fs.text, offset, 0);
		const client = rel.item?.client;
		if (client === undefined) return null;
		return fs.clients.has(client) ? "local" : "remote";
	}

	/** Lines (0-based, in the current Y text) where collaborators' cursors are. */
	remoteCursorLines(path: string): Set<number> {
		const out = new Set<number>();
		const fs = this.files.get(path);
		const aw = fs?.awareness;
		if (!fs || !aw) return out;
		const text = fs.text.toJSON();
		aw.getStates().forEach((state, clientId) => {
			if (clientId === fs.doc.clientID) return;
			const cursor = (state as { cursor?: { head?: unknown; anchor?: unknown } }).cursor;
			for (const rp of [cursor?.head, cursor?.anchor]) {
				if (!rp) continue;
				try {
					const abs = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(rp), fs.doc);
					if (abs) out.add(lineOf(text, abs.index));
				} catch {
					/* stale position */
				}
			}
		});
		return out;
	}
}

export function lineOf(text: string, offset: number): number {
	let line = 0;
	for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
	return line;
}

export function lineStart(text: string, line: number): number {
	let pos = 0;
	for (let l = 0; l < line; l++) {
		const nl = text.indexOf("\n", pos);
		if (nl === -1) return -1;
		pos = nl + 1;
	}
	return pos;
}
