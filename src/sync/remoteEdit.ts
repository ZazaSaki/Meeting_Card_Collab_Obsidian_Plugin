// Marks CodeMirror transactions that carry text typed by someone else (live collaboration),
// so the plugin's automatic features (auto ids, remote close) only react to the local user.

import { Annotation, Transaction } from "@codemirror/state";

export const remoteEdit = Annotation.define<boolean>();

export function isRemoteTransaction(tr: Transaction): boolean {
	return tr.annotation(remoteEdit) === true;
}
