// Applies pure text mutations to vault files — the ONLY write path of the plugin.
//  * File open in an editor  -> one minimal editor change (cursor-safe). User actions (board, drawer)
//                               are undoable; automatic ones (remote close/re-open, ticket sync) pass
//                               { undoable: false } so Ctrl+Z can't silently revert them.
//  * Otherwise               -> app.vault.process (atomic read-modify-write).
// No "pendingWrites" echo suppression: every mutation is idempotent and the store re-index is too.
//
// Operations: `operation(meta, async op => …)` groups every write made inside it (pass `{ op }` to
// apply) into ONE record handed to the operation sink (the change log). A write without an
// operation is recorded on its own.

import { App, MarkdownView, Notice, TFile } from "obsidian";
import { Transaction } from "@codemirror/state";
import { minimalChange } from "../core/diff";
import * as M from "../core/mutations";
import { CardNode, HeadingSegment } from "../types";
import { editorView } from "./editorView";
import { VaultCardStore } from "../store/VaultCardStore";

export type Actor = "user" | "board" | "drawer" | "settings" | "auto";

export interface OperationMeta {
	actor: Actor;
	action: string; // "rename-heading" | "set-status" | "add-tag" | "move-card" | "ticket-sync" | ...
	summary: string;
	subject?: { cardId?: string; heading?: string };
}

export interface WriteRecord {
	path: string;
	before: string;
	after: string;
}

export interface FinishedOperation {
	meta: OperationMeta;
	writes: WriteRecord[];
	notes: string[];
}

export class OperationContext {
	readonly writes: WriteRecord[] = [];
	readonly notes: string[] = [];
	constructor(public meta: OperationMeta) {}

	/** Record a write (several writes to one file are merged into one before → after pair). */
	record(path: string, before: string, after: string): void {
		const prev = this.writes.find(w => w.path === path);
		if (prev) prev.after = after;
		else this.writes.push({ path, before, after });
	}

	/** Extra human-readable detail for the log entry (settings changes, conflicts…). */
	note(text: string): void {
		this.notes.push(text);
	}
}

export interface ApplyOptions {
	undoable?: boolean;
	/** Collect this write into an open operation. */
	op?: OperationContext;
	/** Metadata for a single write outside an operation (defaults to a generic user edit). */
	meta?: OperationMeta;
}

export type WriteListener = (path: string, meta: OperationMeta) => void;

export class MarkdownMutator {
	private sink: ((op: FinishedOperation) => void | Promise<void>) | null = null;
	private writeListeners: WriteListener[] = [];

	constructor(private app: App, private store: VaultCardStore) {}

	/** Where finished operations go (the change log). */
	setOperationSink(sink: (op: FinishedOperation) => void | Promise<void>): void {
		this.sink = sink;
	}

	/** Called right BEFORE the store re-indexes a file the mutator just wrote. */
	onWrite(listener: WriteListener): () => void {
		this.writeListeners.push(listener);
		return () => {
			this.writeListeners = this.writeListeners.filter(l => l !== listener);
		};
	}

	private openView(path: string): MarkdownView | null {
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const v = leaf.view;
			if (v instanceof MarkdownView && v.file?.path === path) return v;
		}
		return null;
	}

	/** Current text of a file: the live editor text when it is open, else the file on disk. */
	async readText(file: TFile): Promise<string> {
		const view = this.openView(file.path);
		return view ? view.editor.getValue() : this.app.vault.read(file);
	}

	/** Run `fn`, collecting every write made with `{ op }` into one logged operation. */
	async operation<T>(meta: OperationMeta, fn: (op: OperationContext) => Promise<T>): Promise<T> {
		const op = new OperationContext(meta);
		try {
			return await fn(op);
		} finally {
			await this.finish(op);
		}
	}

	private async finish(op: OperationContext): Promise<void> {
		if (!this.sink || op.writes.every(w => w.before === w.after)) return;
		try {
			await this.sink({ meta: op.meta, writes: op.writes.filter(w => w.before !== w.after), notes: op.notes });
		} catch (e) {
			console.error("Meeting Composer: could not log operation", e);
		}
	}

	private wrote(file: TFile, after: string, meta: OperationMeta): void {
		for (const l of this.writeListeners) {
			try {
				l(file.path, meta);
			} catch (e) {
				console.error(e);
			}
		}
		if (this.store.inScope(file.path)) this.store.indexNow(file, after);
	}

	/** Returns true when the file changed. */
	async apply(filePath: string, fn: (text: string) => string, opts: ApplyOptions = {}): Promise<boolean> {
		const file = this.app.vault.getAbstractFileByPath(filePath);
		if (!(file instanceof TFile)) {
			new Notice(`Meeting Composer: file not found: ${filePath}`);
			return false;
		}
		const meta = opts.op?.meta ?? opts.meta ?? { actor: "user", action: "edit", summary: `Edit ${file.basename}` };
		const own = opts.op ? null : new OperationContext(meta);
		const op = opts.op ?? own!;
		try {
			const view = file.extension === "md" ? this.openView(filePath) : null;
			if (view) {
				const editor = view.editor;
				const before = editor.getValue();
				const after = fn(before);
				const change = minimalChange(before, after);
				if (!change) return false;
				const cm = editorView(editor);
				if (opts.undoable === false && cm && typeof cm.dispatch === "function") {
					cm.dispatch({
						changes: { from: change.start, to: change.end, insert: change.insert },
						annotations: Transaction.addToHistory.of(false),
					});
				} else {
					editor.replaceRange(change.insert, editor.offsetToPos(change.start), editor.offsetToPos(change.end));
				}
				op.record(filePath, before, after);
				this.wrote(file, after, meta);
				return true;
			}
			let before = "";
			let changed = false;
			const result = await this.app.vault.process(file, data => {
				before = data;
				const next = fn(data);
				changed = next !== data;
				return next;
			});
			if (changed) {
				op.record(filePath, before, result);
				this.wrote(file, result, meta);
			}
			return changed;
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			new Notice(`Meeting Composer: ${msg}`);
			console.error("Meeting Composer mutation failed", e);
			return false;
		} finally {
			if (own) await this.finish(own);
		}
	}

	private cardMeta(card: CardNode, actor: Actor, action: string, summary: string): OperationMeta {
		return { actor, action, summary, subject: { cardId: card.id } };
	}

	setStatus(card: CardNode, status: "open" | "closed", opts: ApplyOptions & { actor?: Actor } = {}) {
		const meta = opts.meta ?? this.cardMeta(card, opts.actor ?? "user", "set-status", `${status === "closed" ? "Close" : "Re-open"} "${card.title}"`);
		return this.apply(card.filePath, t => M.setStatus(t, card.id, status), { ...opts, meta });
	}

	addTag(card: CardNode, tag: string, actor: Actor = "user") {
		return this.apply(card.filePath, t => M.addTag(t, card.id, tag), { meta: this.cardMeta(card, actor, "add-tag", `Add ${tag} to "${card.title}"`) });
	}

	removeTag(card: CardNode, tag: string, actor: Actor = "user") {
		return this.apply(card.filePath, t => M.removeTag(t, card.id, tag), { meta: this.cardMeta(card, actor, "remove-tag", `Remove ${tag} from "${card.title}"`) });
	}

	setTitle(card: CardNode, title: string, actor: Actor = "user") {
		return this.apply(card.filePath, t => M.setTitle(t, card.id, title), { meta: this.cardMeta(card, actor, "set-title", `Rename card "${card.title}" → "${title}"`) });
	}

	setDescription(card: CardNode, description: string, actor: Actor = "user") {
		return this.apply(card.filePath, t => M.setDescription(t, card.id, description), {
			meta: this.cardMeta(card, actor, "set-description", `Edit description of "${card.title}"`),
		});
	}

	moveToHeading(card: CardNode, target: HeadingSegment[], actor: Actor = "user") {
		return this.apply(card.filePath, t => M.moveCardToHeading(t, card.id, target), {
			meta: this.cardMeta(card, actor, "move-card", `Move "${card.title}" → ${target.map(s => s.text).join(" › ")}`),
		});
	}

	/** Several transforms on one file in a single write. */
	applyAll(card: CardNode, fns: ((text: string) => string)[], meta?: OperationMeta) {
		return this.apply(card.filePath, t => fns.reduce((acc, f) => f(acc), t), {
			meta: meta ?? this.cardMeta(card, "user", "edit-card", `Edit "${card.title}"`),
		});
	}
}
