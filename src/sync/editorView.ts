import type { Editor } from "obsidian";
import type { EditorView } from "@codemirror/view";

/** The CodeMirror 6 view behind an Obsidian Editor (Obsidian exposes it as `editor.cm`). */
export function editorView(editor: Editor): EditorView | undefined {
	return (editor as Editor & { cm?: EditorView }).cm;
}
