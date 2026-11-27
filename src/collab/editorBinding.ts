// CodeMirror 6 binding between one editor and a file's Y.Text (live typing + remote cursors).
//
// Based on y-codemirror.next's ySync plugin (MIT), with three changes for Obsidian:
//  * remote changes are dispatched with addToHistory=false (Ctrl+Z only undoes your own typing),
//    Transaction.remote and our remoteEdit annotation (auto ids / remote close ignore them);
//  * local changes are only pushed while the editor still shows the bound file and its length
//    matches the Y.Text — otherwise the binding is suspended instead of corrupting the shared doc;
//  * the Y.UndoManager created by YSyncConfig is destroyed when the binding is removed.

import { Compartment, Extension, Transaction } from "@codemirror/state";
import { EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import * as Y from "yjs";
import { YSyncConfig, ySyncFacet, yRemoteSelections, yRemoteSelectionsTheme } from "y-codemirror.next";
import type { Awareness } from "y-protocols/awareness";
import { remoteEdit } from "../sync/remoteEdit";

/** Holds the per-editor collab extension (empty when the file is not synced). */
export const collabCompartment = new Compartment();

export interface BindingGuard {
	/** false when the editor no longer shows the bound file */
	stillBound(view: EditorView): boolean;
	/** called once when the binding detects it is out of step */
	onBroken(view: EditorView, reason: string): void;
}

export class CollabSyncConfig extends YSyncConfig {
	// y-codemirror.next types these as any
	declare ytext: Y.Text;
	declare awareness: Awareness;

	constructor(ytext: Y.Text, awareness: Awareness, readonly guard: BindingGuard) {
		super(ytext, awareness);
	}
}

class CollabSyncPluginValue {
	private conf: CollabSyncConfig;
	private ytext: Y.Text;
	private broken = false;
	private observer: (event: Y.YTextEvent, tr: Y.Transaction) => void;

	constructor(private view: EditorView) {
		this.conf = view.state.facet(ySyncFacet) as CollabSyncConfig;
		this.ytext = this.conf.ytext;
		this.observer = (event, tr) => {
			if (tr.origin === this.conf || this.broken) return;
			const changes: { from: number; to: number; insert: string }[] = [];
			let pos = 0;
			for (const d of event.delta) {
				if (d.insert != null) changes.push({ from: pos, to: pos, insert: d.insert as string });
				else if (d.delete != null) {
					changes.push({ from: pos, to: pos + d.delete, insert: "" });
					pos += d.delete;
				} else pos += d.retain ?? 0;
			}
			view.dispatch({
				changes,
				annotations: [remoteEdit.of(true), Transaction.addToHistory.of(false), Transaction.remote.of(true)],
			});
		};
		this.ytext.observe(this.observer);
	}

	update(update: ViewUpdate): void {
		if (!update.docChanged || this.broken) return;
		const local = update.transactions.filter(tr => tr.docChanged && tr.annotation(remoteEdit) !== true);
		if (local.length === 0) return;
		if (!this.conf.guard.stillBound(this.view)) return this.breakBinding("the editor switched to another file");
		if (update.startState.doc.length !== this.ytext.length) return this.breakBinding("editor and shared text are out of step");
		this.ytext.doc?.transact(() => {
			let adj = 0;
			update.changes.iterChanges((fromA, toA, _fromB, _toB, insert) => {
				const text = insert.sliceString(0, insert.length, "\n");
				if (fromA !== toA) this.ytext.delete(fromA + adj, toA - fromA);
				if (text.length > 0) this.ytext.insert(fromA + adj, text);
				adj += text.length - (toA - fromA);
			});
		}, this.conf);
	}

	private breakBinding(reason: string): void {
		this.broken = true;
		this.ytext.unobserve(this.observer);
		this.conf.guard.onBroken(this.view, reason);
	}

	destroy(): void {
		this.ytext.unobserve(this.observer);
	}
}

const collabSync = ViewPlugin.fromClass(CollabSyncPluginValue);

export function collabExtension(conf: CollabSyncConfig): Extension {
	return [ySyncFacet.of(conf), collabSync, yRemoteSelectionsTheme, yRemoteSelections];
}
