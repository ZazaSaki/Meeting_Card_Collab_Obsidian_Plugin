// "Show change log": newest entries first; expanding one shows its files and diffs.

import { App, Modal } from "obsidian";
import { ChangeLogEntry, FileChange } from "../core/changeLog";

const PAGE = 100;
const MAX_DIFF_CHARS = 2000;

function clip(s: string): string {
	return s.length > MAX_DIFF_CHARS ? s.slice(0, MAX_DIFF_CHARS) + `… (${s.length - MAX_DIFF_CHARS} more characters)` : s;
}

function lineOf(change: FileChange): string {
	return change.start === 0 && change.end === 0 && change.removed === "" ? "" : `at offset ${change.start}`;
}

export class ChangeLogModal extends Modal {
	private shown = PAGE;

	constructor(app: App, private load: () => Promise<ChangeLogEntry[]>, private logPath: string) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("mc2-changelog-modal");
		this.titleEl.setText("Meeting Composer — change log");
		void this.render();
	}

	private async render(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		const entries = await this.load();
		contentEl.createDiv({
			cls: "mc2-muted",
			text: `${entries.length} entr${entries.length === 1 ? "y" : "ies"}, newest first. Stored in ${this.logPath}.`,
		});
		if (entries.length === 0) {
			contentEl.createDiv({ text: "Nothing logged yet." });
			return;
		}
		const list = contentEl.createDiv("mc2-changelog");
		for (const e of entries.slice(0, this.shown)) {
			const d = list.createEl("details", { cls: "mc2-changelog-entry" });
			const s = d.createEl("summary");
			s.createSpan({ cls: "mc2-changelog-time", text: new Date(e.time).toLocaleString() });
			s.createSpan({ cls: `mc2-changelog-actor mc2-actor-${e.actor}`, text: e.actor });
			s.createSpan({ cls: "mc2-changelog-summary", text: e.summary });
			s.createSpan({ cls: "mc2-muted", text: `${e.filesAffected} file${e.filesAffected === 1 ? "" : "s"}` });
			// TODO(undo): an "Undo" button goes here — revert e.changes in reverse order with
			// canRevert/revertChange (src/core/changeLog.ts) through MarkdownMutator.apply().
			d.addEventListener("toggle", () => {
				if (!d.open || d.dataset.filled) return;
				d.dataset.filled = "1";
				const body = d.createDiv("mc2-changelog-body");
				body.createDiv({ cls: "mc2-muted", text: `${e.action}${e.subject?.cardId ? " · ^" + e.subject.cardId : ""}${e.subject?.heading ? " · " + e.subject.heading : ""}` });
				for (const note of e.details ?? []) body.createDiv({ cls: "mc2-changelog-note", text: note });
				for (const c of e.changes) {
					const f = body.createDiv("mc2-changelog-file");
					f.createDiv({ cls: "mc2-changelog-path", text: `${c.path} ${lineOf(c)}` });
					if (c.removed) f.createEl("pre", { cls: "mc2-diff-del", text: clip(c.removed) });
					if (c.inserted) f.createEl("pre", { cls: "mc2-diff-add", text: clip(c.inserted) });
				}
			});
		}
		if (entries.length > this.shown) {
			const more = contentEl.createEl("button", { text: `Show ${Math.min(PAGE, entries.length - this.shown)} more` });
			more.addEventListener("click", () => {
				this.shown += PAGE;
				void this.render();
			});
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
