// Obsidian glue for live sync: settings/session, vault events -> SyncEngine, editor bindings,
// status bar, and the hooks that keep auto ids / remote close acting on local edits only.

import { App, editorInfoField, Notice, Plugin, requestUrl, TAbstractFile, TFile } from "obsidian";
import { Transaction } from "@codemirror/state";
import { EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { minimalChange } from "../core/diff";
import { remoteEdit } from "../sync/remoteEdit";
import { ApiUser, ApiWorkspace, collabUrl, CollabApi, HttpFn, normalizeServerUrl, pickTokens, Session, Tokens } from "./api";
import { collabCompartment, collabExtension, CollabSyncConfig } from "./editorBinding";
import { ObsidianVault } from "./ObsidianVault";
import { clearIdb, IdbPersistence } from "./persistence";
import { inSyncScope, parseFolderList, parseSharedTopicLists, Role, SharedTopicLists, TOPIC_LISTS_KEY } from "./protocol";
import type { PriorityLists } from "../topics/types";
import { EngineStatus, lineStart, LocalUser, SyncEngine } from "./SyncEngine";
import { userColor } from "./textMerge";
import type { CardNode } from "../types";
import type { Mention } from "../core/ticketSync";
import { findTags, LIFECYCLE_TAGS } from "../core/syntax";

export interface CollabSettings {
	enabled: boolean;
	serverUrl: string;
	email: string;
	user: ApiUser | null;
	tokens: Tokens | null;
	workspaceId: string;
	workspaceName: string;
	workspaceRole: Role | "";
	/** synced markdown folders ("" = whole vault); empty list = the minutes directory */
	folders: string[];
	/** log sync activity to the developer console */
	debugLog: boolean;
	/** the topic ordering changed while sync was off: upload it (instead of taking the server's) on the next connect */
	topicListsPending: boolean;
	/** workspaces whose first sync (reconcile) finished in this vault */
	reconciled: Record<string, boolean>;
}

export const DEFAULT_COLLAB_SETTINGS: CollabSettings = {
	enabled: false,
	serverUrl: "",
	email: "",
	user: null,
	tokens: null,
	workspaceId: "",
	workspaceName: "",
	workspaceRole: "",
	folders: [],
	debugLog: false,
	topicListsPending: false,
	reconciled: {},
};

export interface CollabHost {
	app: App;
	plugin: Plugin;
	settings(): CollabSettings;
	save(): Promise<void>;
	minutesDir(): string;
	/** the topic ordering (Settings → Topic ordering), shared with the workspace */
	topicLists(): PriorityLists;
	/** apply a topic ordering received from the workspace */
	applyRemoteTopicLists(lists: PriorityLists, by: string): Promise<void>;
}

interface Binding {
	view: EditorView;
	conf: CollabSyncConfig;
}

const obsidianHttp: HttpFn = async req => {
	const res = await requestUrl({ url: req.url, method: req.method, headers: req.headers, body: req.body, throw: false });
	let json: unknown = null;
	try {
		json = res.json;
	} catch {
		json = null;
	}
	return { status: res.status, json };
};

function viewPath(view: EditorView): string | null {
	return view.state.field(editorInfoField, false)?.file?.path ?? null;
}

export class CollabManager {
	readonly api: CollabApi;
	readonly session: Session;
	private engine: SyncEngine | null = null;
	private starting: Promise<void> | null = null;
	private statusEl: HTMLElement | null = null;
	private lastStatus: EngineStatus | null = null;
	private views = new Set<EditorView>();
	private viewPaths = new WeakMap<EditorView, string | null>();
	private bindings = new Map<string, Binding>();
	private statusListeners = new Set<(s: EngineStatus | null) => void>();

	constructor(private host: CollabHost) {
		this.api = new CollabApi(() => normalizeServerUrl(host.settings().serverUrl), obsidianHttp);
		this.session = new Session(
			this.api,
			() => host.settings().tokens,
			async (tokens, user) => {
				const s = host.settings();
				s.tokens = tokens;
				if (user) s.user = user;
				await host.save();
			},
		);
	}

	// ---------- lifecycle ----------

	load(): void {
		const { plugin, app } = this.host;
		this.statusEl = plugin.addStatusBarItem();
		this.statusEl.addClass("mc-collab-status");
		this.statusEl.onClickEvent(() => this.showStatusNotice());
		this.renderStatus();

		// eslint-disable-next-line @typescript-eslint/no-this-alias -- the CodeMirror view plugin classes below need this manager
		const mgr = this;
		plugin.registerEditorExtension([
			collabCompartment.of([]),
			ViewPlugin.fromClass(class {
				constructor(readonly view: EditorView) {
					mgr.viewCreated(view);
				}
				update(u: ViewUpdate) {
					mgr.viewUpdated(u.view);
				}
				destroy() {
					mgr.viewDestroyed(this.view);
				}
			}),
		]);

		const forward = (fn: (e: SyncEngine) => unknown) => {
			if (this.engine) void fn(this.engine);
		};
		const synced = (f: TAbstractFile) => f instanceof TFile;
		app.workspace.onLayoutReady(() => {
			plugin.registerEvent(app.vault.on("modify", f => synced(f) && forward(e => e.onLocalModify(f.path))));
			plugin.registerEvent(app.vault.on("create", f => synced(f) && forward(e => e.onLocalCreate(f.path))));
			plugin.registerEvent(app.vault.on("delete", f => synced(f) && forward(e => e.onLocalDelete(f.path))));
			plugin.registerEvent(app.vault.on("rename", (f, old) => synced(f) && forward(e => e.onLocalRename(old, f.path))));
			if (this.host.settings().enabled) void this.start();
		});

		plugin.addCommand({ id: "collab-reconnect", name: "Sync: reconnect to the server", callback: () => void this.restart() });
		plugin.addCommand({ id: "collab-status", name: "Sync: show status", callback: () => this.showStatusNotice() });
	}

	unload(): void {
		void this.stop();
	}

	get running(): boolean {
		return !!this.engine;
	}

	status(): EngineStatus | null {
		return this.lastStatus;
	}

	onStatus(cb: (s: EngineStatus | null) => void): () => void {
		this.statusListeners.add(cb);
		return () => this.statusListeners.delete(cb);
	}

	/** The synced markdown folders ("" = whole vault). With none configured: the minutes directory. */
	scopeFolders(): string[] {
		const list = parseFolderList(this.host.settings().folders ?? []);
		return list.length ? list : [this.host.minutesDir().trim().replace(/^\/+|\/+$/g, "")];
	}

	inScope(path: string): boolean {
		return inSyncScope(path, this.scopeFolders(), this.host.app.vault.configDir);
	}

	localUser(): LocalUser {
		const u = this.host.settings().user;
		const name = u?.name ?? "Me";
		return { id: u?.id ?? "local", name, ...userColor(name) };
	}

	async start(): Promise<void> {
		if (this.engine || this.starting) return this.starting ?? undefined;
		const s = this.host.settings();
		if (!s.enabled) return;
		if (!s.serverUrl || !s.tokens || !s.workspaceId) {
			this.setStatus({ state: "error", message: "Log in and choose a workspace in the settings", online: [], files: 0, pending: 0 });
			return;
		}
		const wid = s.workspaceId;
		const vaultId = (this.host.app as unknown as { appId?: string }).appId ?? this.host.app.vault.getName();
		const engine = new SyncEngine({
			wsUrl: collabUrl(normalizeServerUrl(s.serverUrl)),
			workspaceId: wid,
			getToken: () => this.session.accessToken(),
			user: this.localUser(),
			vault: new ObsidianVault(this.host.app),
			persistence: new IdbPersistence(`mc-collab/${vaultId}/`),
			inScope: p => this.inScope(p),
			isBound: p => this.bindings.has(p),
			reconciled: !!s.reconciled[wid],
			markReconciled: async () => {
				this.host.settings().reconciled[wid] = true;
				await this.host.save();
			},
			log: msg => {
				if (this.host.settings().debugLog) console.debug(`[Meeting Composer sync] ${msg}`);
			},
			onStatus: st => this.setStatus(st),
			onFileReady: p => this.bindPath(p),
			onFileClosed: p => this.unbind(p, false),
			onConflict: (p, copy) => new Notice(`Meeting Composer sync: “${p}” differed from the server. The server version is kept; your version was saved as “${copy}”.`, 15000),
			onSharedReady: () => void this.syncTopicListsOnConnect(),
			onSharedChange: (key, value) => {
				if (key === TOPIC_LISTS_KEY) void this.receiveTopicLists(value);
			},
			onRemoteTreeChange: (kind, p, to) => {
				if (kind === "deleted") new Notice(`Meeting Composer sync: “${p}” was deleted by a collaborator (moved to .trash).`, 8000);
				if (kind === "renamed") new Notice(`Meeting Composer sync: “${p}” was renamed to “${to}”.`, 8000);
			},
		});
		this.engine = engine;
		this.starting = engine.start().catch(e => {
			console.error("Meeting Composer sync failed to start", e);
			this.setStatus({ state: "error", message: e instanceof Error ? e.message : String(e), online: [], files: 0, pending: 0 });
		}).finally(() => {
			this.starting = null;
		});
		return this.starting;
	}

	async stop(): Promise<void> {
		const engine = this.engine;
		if (!engine) return;
		for (const path of [...this.bindings.keys()]) this.unbind(path, false);
		this.engine = null;
		await engine.stop();
		this.setStatus(null);
	}

	async restart(): Promise<void> {
		await this.stop();
		await this.start();
	}

	/** Forget the local sync state of this vault for the current workspace (next start reconciles again). */
	async resetLocalState(): Promise<number> {
		await this.stop();
		const s = this.host.settings();
		const vaultId = (this.host.app as unknown as { appId?: string }).appId ?? this.host.app.vault.getName();
		const n = await clearIdb(`mc-collab/${vaultId}/ws:${s.workspaceId}`);
		delete s.reconciled[s.workspaceId];
		s.enabled = false;
		await this.host.save();
		return n;
	}

	// ---------- account / workspace (used by the settings tab) ----------

	async login(email: string, password: string): Promise<ApiUser> {
		const r = await this.api.login(email, password);
		await this.storeAuth(email, r);
		return r.user;
	}

	async register(email: string, password: string, name: string, inviteCode: string): Promise<ApiUser> {
		const r = await this.api.register(email, password, name, inviteCode);
		await this.storeAuth(email, r);
		if (r.joined) {
			const me = await this.api.me(await this.session.accessToken());
			const ws = me.workspaces.find(w => w.id === r.joined?.workspaceId);
			if (ws) await this.chooseWorkspace(ws);
		}
		return r.user;
	}

	private async storeAuth(email: string, r: Tokens & { user: ApiUser }): Promise<void> {
		const s = this.host.settings();
		s.email = email;
		s.user = r.user;
		s.tokens = pickTokens(r);
		await this.host.save();
	}

	async logout(): Promise<void> {
		await this.stop();
		const s = this.host.settings();
		if (s.tokens) await this.api.logout(s.tokens.refreshToken).catch(() => undefined);
		s.tokens = null;
		s.user = null;
		s.enabled = false;
		await this.host.save();
	}

	async workspaces(): Promise<ApiWorkspace[]> {
		return (await this.api.me(await this.session.accessToken())).workspaces;
	}

	async createWorkspace(name: string): Promise<ApiWorkspace> {
		const ws = await this.api.createWorkspace(await this.session.accessToken(), name);
		await this.chooseWorkspace(ws);
		return ws;
	}

	async joinWorkspace(code: string): Promise<ApiWorkspace> {
		const ws = await this.api.acceptInvite(await this.session.accessToken(), code);
		await this.chooseWorkspace(ws);
		return ws;
	}

	async chooseWorkspace(ws: ApiWorkspace): Promise<void> {
		const s = this.host.settings();
		const changed = s.workspaceId !== ws.id;
		s.workspaceId = ws.id;
		s.workspaceName = ws.name;
		s.workspaceRole = ws.role;
		if (changed) s.topicListsPending = false; // a new workspace's ordering wins over this vault's
		await this.host.save();
		if (changed && this.engine) await this.restart();
	}

	async createInvite(role: "editor" | "viewer"): Promise<string> {
		const s = this.host.settings();
		const r = await this.api.createInvite(await this.session.accessToken(), s.workspaceId, role);
		return r.code;
	}

	// ---------- editor bindings ----------

	private viewCreated(view: EditorView): void {
		this.views.add(view);
		this.viewPaths.set(view, viewPath(view));
		this.deferBind(view);
	}

	private viewUpdated(view: EditorView): void {
		const now = viewPath(view);
		const before = this.viewPaths.get(view) ?? null;
		if (now === before) return;
		this.viewPaths.set(view, now);
		if (before && this.bindings.get(before)?.view === view) this.unbind(before, true);
		this.deferBind(view);
	}

	private viewDestroyed(view: EditorView): void {
		this.views.delete(view);
		for (const [path, b] of this.bindings) if (b.view === view) this.unbind(path, true);
	}

	private deferBind(view: EditorView, attempt = 0): void {
		window.setTimeout(() => void this.tryBind(view, attempt), attempt === 0 ? 0 : 100);
	}

	/** A file became ready in the engine: bind an editor that shows it. */
	private bindPath(path: string): void {
		for (const v of this.views) if (viewPath(v) === path) return this.deferBind(v);
	}

	/**
	 * Binds an editor to the shared text. Obsidian may create the editor before the note's content is
	 * loaded (an empty document, or the previous note's text, for a moment): we only bind once the
	 * editor shows the disk text or the shared text, retrying for ~10 s and otherwise staying unbound.
	 */
	private async tryBind(view: EditorView, attempt = 0): Promise<void> {
		const engine = this.engine;
		const path = viewPath(view);
		if (!engine || !path || !this.views.has(view) || !this.inScope(path) || this.bindings.has(path)) return;
		const fs = engine.getFile(path);
		const awareness = fs?.awareness;
		if (!fs || !fs.ready || !awareness) return; // bindPath() retries when it is ready
		const disk = await this.host.app.vault.adapter.read(path).catch(() => null);
		if (this.engine !== engine || viewPath(view) !== path || !this.views.has(view) || this.bindings.has(path) || fs.destroyed) return;
		const editorText = view.state.doc.toString();
		if (editorText !== disk && editorText !== fs.text.toJSON()) {
			// The editor does not show this note yet. When switching notes in a tab, Obsidian points the
			// view at the new file before it loads its text, so for a moment the editor still holds the
			// PREVIOUS note. Pushing that into this note's shared text overwrote notes with the text of
			// the note opened before them. Never bind in that state: keep waiting, and if it lasts, stay
			// unbound. Typing in an unbound editor still syncs: Obsidian saves it and onLocalModify merges it.
			if (attempt < 100) this.deferBind(view, attempt + 1);
			else console.warn(`[Meeting Composer sync] ${path}: editor never showed the note's text; live binding skipped`);
			return;
		}
		const text = engine.prepareBind(path, editorText);
		if (text === null) return;
		const conf = new CollabSyncConfig(fs.text, awareness, {
			stillBound: v => viewPath(v) === path,
			onBroken: (v, reason) => {
				console.warn(`[Meeting Composer sync] editor binding for ${path} suspended: ${reason}`);
				this.unbind(path, true);
				this.deferBind(v, 1);
			},
		});
		// the engine keeps unbound docs' awareness at null (no traffic); setLocalStateField is a no-op on null
		awareness.setLocalState({ ...(awareness.getLocalState() ?? {}), user: this.localUser() });
		this.bindings.set(path, { view, conf });
		const change = minimalChange(editorText, text);
		view.dispatch({
			changes: change ? { from: change.start, to: change.end, insert: change.insert } : undefined,
			effects: collabCompartment.reconfigure(collabExtension(conf)),
			annotations: [remoteEdit.of(true), Transaction.addToHistory.of(false)],
		});
	}

	private unbind(path: string, rebindOther: boolean): void {
		const b = this.bindings.get(path);
		if (!b) return;
		this.bindings.delete(path);
		b.conf.undoManager.destroy();
		try {
			b.conf.awareness.setLocalState(null);
		} catch {
			/* provider already destroyed */
		}
		const view = b.view;
		window.setTimeout(() => {
			if (this.views.has(view) && !this.bindingsHasView(view)) {
				try {
					view.dispatch({ effects: collabCompartment.reconfigure([]) });
				} catch {
					/* view gone */
				}
			}
		}, 0);
		this.engine?.onUnbound(path);
		if (rebindOther) {
			for (const v of this.views) if (v !== view && viewPath(v) === path) return this.deferBind(v);
		}
	}

	private bindingsHasView(view: EditorView): boolean {
		for (const b of this.bindings.values()) if (b.view === view) return true;
		return false;
	}

	isBound(path: string): boolean {
		return this.bindings.has(path);
	}

	// ---------- hooks for auto ids / remote close ----------

	/** Auto ids: leave lines whose card tag a collaborator typed, or where their cursor is. */
	skipLine(path: string, text: string, line: number): boolean {
		const engine = this.engine;
		if (!engine || !engine.getFile(path)) return false;
		if (engine.remoteCursorLines(path).has(line)) return true;
		const start = lineStart(text, line);
		if (start < 0) return false;
		const end = text.indexOf("\n", start);
		const lineText = text.slice(start, end === -1 ? undefined : end);
		const m = /#(open|closed)-(card|ticket)\b/i.exec(lineText);
		return !!m && engine.authorOf(path, start + m.index) === "remote";
	}

	// ---------- topic ordering shared with the workspace ----------

	private canWrite(): boolean {
		const role = this.host.settings().workspaceRole;
		return role === "owner" || role === "editor";
	}

	/** Publish this vault's topic ordering (call after the user changed it). */
	async publishTopicLists(): Promise<void> {
		const s = this.host.settings();
		const engine = this.engine;
		if (!engine || !this.canWrite()) {
			// sync off / not connected yet: remember to upload it on the next connect
			if (s.workspaceId && this.canWrite() && !s.topicListsPending) {
				s.topicListsPending = true;
				await this.host.save();
			}
			return;
		}
		engine.setShared(TOPIC_LISTS_KEY, this.sharedValue());
		if (s.topicListsPending) {
			s.topicListsPending = false;
			await this.host.save();
		}
	}

	private sharedValue(): SharedTopicLists {
		const l = this.host.topicLists();
		return {
			priorityBeforeCities: [...l.priorityBeforeCities],
			cities: [...l.cities],
			priorityAfterCities: [...l.priorityAfterCities],
			updatedAt: Date.now(),
			by: this.localUser().name,
		};
	}

	/**
	 * After (re)connecting: a local change made while sync was off is uploaded; otherwise the
	 * workspace's ordering wins (like notes on the first sync). A workspace without one gets this vault's.
	 */
	private async syncTopicListsOnConnect(): Promise<void> {
		const engine = this.engine;
		if (!engine) return;
		const s = this.host.settings();
		if (s.topicListsPending && this.canWrite()) return this.publishTopicLists();
		const remote = parseSharedTopicLists(engine.getShared(TOPIC_LISTS_KEY));
		if (remote) return this.receiveTopicLists(remote);
		const l = this.host.topicLists();
		const any = l.priorityBeforeCities.length + l.cities.length + l.priorityAfterCities.length > 0;
		if (any && this.canWrite()) engine.setShared(TOPIC_LISTS_KEY, this.sharedValue());
	}

	private async receiveTopicLists(value: unknown): Promise<void> {
		const remote = parseSharedTopicLists(value);
		if (!remote) return;
		const l = this.host.topicLists();
		const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
		if (same(l.priorityBeforeCities, remote.priorityBeforeCities) && same(l.cities, remote.cities) && same(l.priorityAfterCities, remote.priorityAfterCities)) return;
		await this.host.applyRemoteTopicLists(
			{ priorityBeforeCities: remote.priorityBeforeCities, cities: remote.cities, priorityAfterCities: remote.priorityAfterCities },
			remote.by,
		);
	}

	/**
	 * Ticket sync: was this change of a card mention (status, tags, title, heading) made by a collaborator?
	 * Looks at who typed the text the change inserted: the new status tag, added tags, the new title, or
	 * (moved block) the line itself. A pure deletion leaves nothing to inspect: then it counts as remote
	 * only while a collaborator's cursor is on that line. Unknown (file not synced yet) = local.
	 */
	isRemoteChange(before: Mention, after: Mention): boolean {
		const engine = this.engine;
		const fs = engine?.getFile(after.file);
		if (!engine || !fs) return false;
		const text = fs.text.toJSON();
		const lines = text.split("\n");
		// the store may lag a little behind the live text: find the mention's line by its card id, nearest first
		const marker = after.kind === "origin" ? `^${after.cardId}` : `#^${after.cardId}`;
		let idx = -1;
		for (let d = 0; d < lines.length && idx === -1; d++) {
			for (const i of [after.line - d, after.line + d]) {
				if (i >= 0 && i < lines.length && lines[i].includes(marker)) {
					idx = i;
					break;
				}
			}
		}
		if (idx === -1) return false;
		const start = lineStart(text, idx);
		const line = lines[idx];
		const offsets: number[] = [];
		const found = findTags(line);
		const mark = (pred: (tag: string) => boolean) => {
			for (const t of found) if (pred(t.tag)) offsets.push(start + t.start, start + t.end - 1);
		};
		if (before.status !== after.status) mark(t => LIFECYCLE_TAGS.includes(t));
		const added = after.tags.filter(t => !before.tags.includes(t));
		if (added.length) mark(t => added.includes(t));
		if ((before.title ?? "") !== (after.title ?? "") && after.title) {
			const at = line.indexOf(after.title);
			if (at >= 0) offsets.push(start + at, start + at + after.title.length - 1);
		}
		if (before.slug !== after.slug) offsets.push(start);
		const authors = offsets.map(o => engine.authorOf(after.file, o)).filter((a): a is "local" | "remote" => a !== null);
		if (authors.length) return authors.every(a => a === "remote");
		return engine.remoteCursorLines(after.file).has(idx);
	}

	/** Remote close: was the #closed-card of this recall typed by a collaborator? */
	isForeignRecall(card: CardNode, recall: CardNode["recalls"][number]): boolean {
		const engine = this.engine;
		const fs = engine?.getFile(recall.sourceFilePath);
		if (!engine || !fs) return false;
		const text = fs.text.toJSON();
		const lines = text.split("\n");
		const isIt = (l: string | undefined) => !!l && l.includes(`^${card.id}`) && /#closed-(card|ticket)\b/i.test(l);
		let idx = isIt(lines[recall.anchorLine]) ? recall.anchorLine : -1;
		if (idx === -1) idx = lines.findIndex(l => isIt(l) && (!recall.timestamp || l.includes(recall.timestamp)));
		if (idx === -1) return false;
		const m = /#closed-(card|ticket)\b/i.exec(lines[idx]);
		if (!m) return false;
		return engine.authorOf(recall.sourceFilePath, lineStart(text, idx) + m.index) === "remote";
	}

	// ---------- status bar ----------

	private setStatus(st: EngineStatus | null): void {
		this.lastStatus = st;
		this.renderStatus();
		this.statusListeners.forEach(cb => cb(st));
	}

	private renderStatus(): void {
		const el = this.statusEl;
		if (!el) return;
		const st = this.lastStatus;
		el.empty();
		const s = this.host.settings();
		if (!s.enabled) {
			el.hide();
			return;
		}
		el.show();
		const icon = !st ? "○" : st.state === "online" ? "●" : st.state === "error" ? "✕" : st.state === "offline" ? "◌" : "◐";
		const label = !st
			? "Sync off"
			: st.state === "online"
				? `Synced · ${st.online.length} online${st.pending ? ` · ${st.pending} pending` : ""}`
				: st.state === "reconciling"
					? "First sync…"
					: st.state === "offline"
						? `Offline${st.pending ? ` · ${st.pending} pending` : ""}`
						: st.state === "error"
							? "Sync error"
							: st.state === "connecting"
								? "Connecting…"
								: "Sync stopped";
		el.createSpan({ cls: `mc-collab-dot mc-collab-${st?.state ?? "off"}`, text: icon });
		el.createSpan({ text: " " + label });
		el.setAttr("aria-label", st?.message ?? `Meeting Composer sync: ${s.workspaceName || "no workspace"}`);
	}

	showStatusNotice(): void {
		const s = this.host.settings();
		const st = this.lastStatus;
		if (!s.enabled) {
			new Notice("Meeting Composer sync is off (Settings → Meeting Composer → Sync server).");
			return;
		}
		const lines = [
			`Meeting Composer sync — ${s.workspaceName || "no workspace"} (${s.workspaceRole || "?"})`,
			`Server: ${s.serverUrl || "not set"}`,
			`State: ${st?.state ?? "stopped"}${st?.message ? ` (${st.message})` : ""}`,
			`Files: ${st?.files ?? 0}, pending changes: ${st?.pending ?? 0}`,
			`Online: ${st?.online.join(", ") || "—"}`,
			`Folders: ${this.scopeFolders().map(f => f || "(whole vault)").join(", ")} + *.orgboard`,
		];
		new Notice(lines.join("\n"), 10000);
	}
}
