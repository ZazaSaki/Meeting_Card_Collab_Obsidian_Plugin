// Auto-appends ^card-xxxxxx to trigger lines once the cursor leaves them (spec §2.2, review fix #17)
// and keeps the title line its own Markdown block (review fix #1). When #open-card / #closed-card is
// erased from a card line, the id is taken off again (unless recalls in other notes link to it).
//
// The change is dispatched to CodeMirror with addToHistory=false so Ctrl+Z goes straight to the
// user's own edits instead of fighting the listener (undo would otherwise remove the id, the
// listener would add it back, and so on).

import { Editor, MarkdownView, Notice, Plugin, TFile, editorInfoField } from "obsidian";
import { EditorView } from "@codemirror/view";
import { Transaction } from "@codemirror/state";
import { assignMissingIds } from "../core/autoId";
import { VaultCardStore } from "../store/VaultCardStore";
import { isRemoteTransaction } from "./remoteEdit";
import { editorView } from "./editorView";

const DELAY_MS = 400;

/** Live sync: lines this vault must not touch (collaborators' card lines / cursors). */
export interface AutoIdCollabHooks {
	skipLine(path: string, text: string, line: number): boolean;
}

export class AutoIdListener {
	private timer: number | null = null;
	/** editors whose last document change came from a collaborator */
	private remoteOnly = new WeakMap<EditorView, boolean>();

	constructor(
		private plugin: Plugin,
		private store: VaultCardStore,
		private enabled: () => boolean,
		private collab: () => AutoIdCollabHooks | null = () => null,
		/** Optional change-log hook (only called when ids were assigned or removed). */
		private log?: (path: string, before: string, after: string, assigned: string[]) => void,
	) {}

	register(): void {
		const { app } = this.plugin;
		this.plugin.registerEvent(app.workspace.on("editor-change", (editor, info) => {
			const file = info.file;
			if (!file) return;
			const cm = editorView(editor);
			// let every update listener run first, then ignore changes typed by collaborators
			queueMicrotask(() => {
				if (cm && this.remoteOnly.get(cm)) return;
				this.schedule(editor, file);
			});
		}));
		this.plugin.registerEditorExtension(EditorView.updateListener.of(update => {
			if (update.docChanged) {
				this.remoteOnly.set(update.view, update.transactions.every(tr => !tr.docChanged || isRemoteTransaction(tr)));
			}
			if (!update.selectionSet || update.docChanged) return;
			const info = update.state.field(editorInfoField, false);
			if (info?.editor && info.file) this.schedule(info.editor, info.file);
		}));
		this.plugin.registerEvent(app.workspace.on("active-leaf-change", () => {
			// leaving a note: no cursor to protect any more
			for (const leaf of app.workspace.getLeavesOfType("markdown")) {
				const v = leaf.view;
				if (v instanceof MarkdownView && v.file && leaf !== app.workspace.getMostRecentLeaf()) {
					this.run(v.editor, v.file, null);
				}
			}
		}));
	}

	private schedule(editor: Editor, file: TFile): void {
		if (this.timer) window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => {
			this.timer = null;
			this.run(editor, file, editor.getCursor().line);
		}, DELAY_MS);
	}

	run(editor: Editor, file: TFile, cursorLine: number | null): void {
		if (!this.enabled() || !this.store.inScope(file.path)) return;
		const before = editor.getValue();
		const collab = this.collab();
		const result = assignMissingIds(before, cursorLine, this.store.allIds(), undefined, {
			stripOrphans: { keepId: id => this.store.hasRecallsElsewhere(id, file.path) },
			skipLine: collab ? line => collab.skipLine(file.path, before, line) : undefined,
		});
		if (result.edits.length === 0) return;

		const cm = editorView(editor);
		if (cm && typeof cm.dispatch === "function") {
			const doc = cm.state.doc;
			cm.dispatch({
				changes: result.edits.map(e => {
					const line = doc.line(e.line + 1);
					return { from: line.from + e.fromCh, to: line.from + e.toCh, insert: e.insert };
				}),
				annotations: Transaction.addToHistory.of(false),
			});
		} else {
			editor.transaction({
				changes: result.edits.map(e => ({
					from: { line: e.line, ch: e.fromCh },
					to: { line: e.line, ch: e.toCh },
					text: e.insert,
				})),
			});
		}
		this.store.indexNow(file, result.text);
		this.log?.(file.path, before, result.text, [...result.assigned, ...result.removed]);
		if (result.removed.length) {
			new Notice(result.removed.length === 1 ? `Card removed (^${result.removed[0]} taken off the line)` : `${result.removed.length} cards removed`);
		}
	}

	destroy(): void {
		if (this.timer) window.clearTimeout(this.timer);
	}
}
