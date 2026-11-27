// Ticket identity consistency glue (plan1 §B3). Watches the store; when the user has finished
// changing a mention (status, tags, title or heading) it brings every other mention of that card
// in line, through MarkdownMutator, as one change-log operation per card.
//
//  * "Finished" = the cursor is no longer on a changed mention block (nor on a heading line) of
//    the active editor. Checked on cursor moves and on an idle timer, so a half-typed "#urg" is
//    never propagated. Files changed outside the active editor are handled on the idle timer.
//  * The plugin's own ticket-sync writes and header renames are not treated as user edits: the
//    snapshot of those files is simply re-based.
//  * A mention that vanishes (cut, before being pasted elsewhere in the file) is kept as a ghost
//    for a while, so a cut + paste is seen as a move.
//  * Remote close / re-open (RemoteCloser) keeps working independently; both are idempotent.

import { EventRef, Notice } from "obsidian";
import {
	applySyncActions,
	CardSyncPlan,
	changedMentions,
	describePlan,
	FileSnapshot,
	Mention,
	planTicketSync,
	sameMentions,
	Snapshot,
	snapshotFile,
} from "../core/ticketSync";
import { VaultCardStore } from "../store/VaultCardStore";
import { MarkdownMutator, OperationMeta } from "./MarkdownMutator";

export type PropagationMode = "auto" | "ask" | "off";

/** The live cursor of the active Markdown editor. */
export interface EditorProbe {
	activeFile(): string | null;
	cursorLine(): number | null;
	/** Live text of the active editor (the store may lag behind by its debounce). */
	activeText?(): string | null;
}

export interface TicketSyncUi {
	/** "ask" mode: offer the change; call apply() when the user accepts. */
	ask(plans: CardSyncPlan[], apply: () => Promise<void>): void;
}

/**
 * Live sync: was this mention change typed by a collaborator? Their own vault propagates it (and those
 * writes reach us through sync), so propagating it here too would apply the same change twice.
 */
export type RemoteChangeCheck = (before: Mention, after: Mention) => boolean;

/** Writes with these actions never count as user edits. */
const OWN_ACTIONS = new Set(["ticket-sync", "rename-heading"]);
const IDLE_MS = 1500;
const CURSOR_MS = 300;
const GHOST_MS = 60_000;

export class TicketSync {
	private base: Snapshot = new Map();
	private ready = false;
	private pending = new Set<string>();
	private rebase = new Set<string>();
	private ghosts = new Map<string, { m: Mention; until: number }>();
	private timer: number | null = null;
	private flushing = false;
	private again = false;
	/** Set while live sync is on (see src/collab). */
	remoteCheck: () => RemoteChangeCheck | null = () => null;

	constructor(
		private store: VaultCardStore,
		private mutator: MarkdownMutator,
		private mode: () => PropagationMode,
		private probe: EditorProbe,
		private ui: TicketSyncUi = defaultUi,
		private now: () => number = () => Date.now(),
	) {}

	attach(register: (ref: EventRef) => void): () => void {
		register(this.store.on("updated", () => this.onUpdated()));
		return this.mutator.onWrite((path, meta) => this.onOwnWrite(path, meta));
	}

	destroy(): void {
		if (this.timer) window.clearTimeout(this.timer);
	}

	/** Files with mention changes not propagated yet (for tests / status). */
	pendingFiles(): string[] {
		return [...this.pending];
	}

	private onOwnWrite(path: string, meta: OperationMeta): void {
		if (OWN_ACTIONS.has(meta.action)) this.rebase.add(path);
	}

	private current(path: string): FileSnapshot | undefined {
		const parsed = this.store.getParsed(path)?.parsed;
		return parsed ? snapshotFile(parsed) : undefined;
	}

	onUpdated(): void {
		if (!this.store.ready) return;
		const paths = this.store.getIndexedPaths();
		if (!this.ready) {
			this.base = new Map();
			for (const p of paths) {
				const s = this.current(p);
				if (s) this.base.set(p, s);
			}
			this.ready = true;
			return;
		}
		const live = new Set(paths);
		for (const p of [...this.base.keys()]) {
			if (!live.has(p)) {
				this.base.delete(p);
				this.pending.delete(p);
			}
		}
		for (const p of paths) {
			const s = this.current(p);
			if (!s) continue;
			const b = this.base.get(p);
			if (this.rebase.has(p) || !b) {
				this.rebase.delete(p);
				this.base.set(p, s);
				continue;
			}
			if (sameMentions(b, s)) this.pending.delete(p);
			else this.pending.add(p);
		}
		if (this.pending.size) this.schedule(IDLE_MS);
	}

	/** Call on every cursor / selection move and leaf change. */
	cursorMoved(): void {
		if (this.pending.size) this.schedule(CURSOR_MS);
	}

	private schedule(ms: number): void {
		if (this.timer) window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => {
			this.timer = null;
			void this.flush();
		}, ms);
	}

	/** Base snapshot of a file plus its recent ghosts (vanished mentions). */
	private baseWithGhosts(path: string): FileSnapshot | undefined {
		const b = this.base.get(path);
		if (!b) return b;
		const t = this.now();
		const keys = new Set(b.mentions.map(m => m.key));
		const extra: Mention[] = [];
		this.ghosts.forEach((g, key) => {
			if (g.until < t) this.ghosts.delete(key);
			else if (g.m.file === path && !keys.has(key)) extra.push(g.m);
		});
		return extra.length ? { ...b, mentions: [...b.mentions, ...extra] } : b;
	}

	/**
	 * The user is still working on a changed mention of the active file:
	 *  - status / tags / title changed → the cursor is still on that mention's line;
	 *  - heading path changed (block moved) → the cursor is inside that block or on a heading line.
	 */
	private busy(path: string, now: FileSnapshot): boolean {
		if (this.probe.activeFile() !== path) return false;
		const line = this.probe.cursorLine();
		if (line === null) return false;
		const prev = this.baseWithGhosts(path);
		const before = new Map((prev?.mentions ?? []).map(m => [m.key, m]));
		const text = this.probe.activeText?.();
		const onHeading = !!text && /^#{1,3}[ \t]/.test(text.split(/\r?\n/)[line] ?? "");
		return changedMentions(prev, now).some(m => {
			if (line === m.line) return true;
			const moved = before.get(m.key)?.slug !== m.slug;
			return moved && (onHeading || (line >= m.line && line <= m.endLine));
		});
	}

	async flush(): Promise<void> {
		if (this.flushing) {
			this.again = true;
			return;
		}
		this.flushing = true;
		try {
			const ready: string[] = [];
			const next: Snapshot = new Map();
			for (const p of this.store.getIndexedPaths()) {
				const s = this.current(p);
				if (s) next.set(p, s);
			}
			for (const p of this.pending) {
				const s = next.get(p);
				if (!s) continue;
				if (!this.busy(p, s)) ready.push(p);
			}
			if (ready.length === 0) return;

			const prev: Snapshot = new Map(this.base);
			for (const p of ready) {
				const withGhosts = this.baseWithGhosts(p);
				if (withGhosts) prev.set(p, withGhosts);
			}
			this.dropRemoteChanges(prev, next, ready);
			const plans = this.mode() === "off" ? [] : planTicketSync(prev, next, ready);
			for (const p of ready) {
				const b = this.base.get(p);
				const s = next.get(p)!;
				// mentions that vanished: remember them for a while (cut → paste = move)
				if (b) {
					const keys = new Set(s.mentions.map(m => m.key));
					for (const m of b.mentions) if (!keys.has(m.key)) this.ghosts.set(m.key, { m, until: this.now() + GHOST_MS });
				}
				for (const m of s.mentions) this.ghosts.delete(m.key);
				this.base.set(p, s);
				this.pending.delete(p);
			}
			if (plans.length === 0) return;
			if (this.mode() === "auto") await this.apply(plans);
			else this.ui.ask(plans, () => this.apply(plans));
		} finally {
			this.flushing = false;
			if (this.again) {
				this.again = false;
				void this.flush();
			} else if (this.pending.size) this.schedule(IDLE_MS);
		}
	}

	/** Treat mention changes made by collaborators as already propagated: their base becomes the new state. */
	private dropRemoteChanges(prev: Snapshot, next: Snapshot, files: string[]): void {
		const isRemote = this.remoteCheck();
		if (!isRemote) return;
		for (const p of files) {
			const b = prev.get(p);
			const s = next.get(p);
			if (!b || !s) continue;
			const remote = new Map<string, Mention>();
			const before = new Map(b.mentions.map(m => [m.key, m]));
			for (const m of changedMentions(b, s)) {
				const old = before.get(m.key);
				if (old && isRemote(old, m)) remote.set(m.key, m);
			}
			if (remote.size) prev.set(p, { ...b, mentions: b.mentions.map(m => remote.get(m.key) ?? m) });
		}
	}

	async apply(plans: CardSyncPlan[]): Promise<void> {
		for (const plan of plans) {
			await this.mutator.operation(
				{ actor: "auto", action: "ticket-sync", summary: describePlan(plan), subject: { cardId: plan.cardId } },
				async op => {
					for (const c of plan.conflicts) op.note(`Conflict: ${c}`);
					let skipped = 0;
					for (const file of new Set(plan.actions.map(a => a.target.file))) {
						await this.mutator.apply(file, text => {
							const r = applySyncActions(text, file, plan.actions);
							skipped += r.skipped;
							return r.text;
						}, { op, undoable: false });
					}
					if (skipped) op.note(`${skipped} mention(s) had changed meanwhile and were skipped`);
				},
			);
		}
	}
}

const defaultUi: TicketSyncUi = {
	ask(plans, apply) {
		const mentions = plans.reduce((n, p) => n + p.mentions, 0);
		const files = new Set(plans.flatMap(p => p.actions.map(a => a.target.file))).size;
		const frag = createFragment();
		const box = frag.createDiv({ cls: "mc2-sync-notice" });
		box.createDiv({ text: "Meeting Composer — keep this ticket consistent?" });
		for (const p of plans) box.createDiv({ cls: "mc2-muted", text: `"${p.title}": ${p.changes.join(", ")}` });
		const btn = box.createEl("button", { cls: "mod-cta", text: `Apply to ${mentions} mention${mentions === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"}` });
		const notice = new Notice(frag, 20000);
		btn.addEventListener("click", () => {
			notice.hide();
			void apply();
		});
	},
};
