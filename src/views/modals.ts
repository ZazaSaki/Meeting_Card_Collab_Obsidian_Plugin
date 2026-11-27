import { App, FuzzySuggestModal, Modal, Setting } from "obsidian";
import { TreeNode } from "../core/tree";
import { CardNode } from "../types";

/** Single text prompt. */
export class PromptModal extends Modal {
	private value = "";
	constructor(app: App, private title: string, private placeholder: string, private onSubmit: (v: string) => void) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText(this.title);
		const submit = () => {
			if (this.value.trim()) this.onSubmit(this.value.trim());
			this.close();
		};
		new Setting(this.contentEl).addText(t => {
			t.setPlaceholder(this.placeholder).onChange(v => (this.value = v));
			t.inputEl.addEventListener("keydown", e => {
				if (e.key === "Enter") submit();
			});
			window.setTimeout(() => t.inputEl.focus(), 0);
		});
		new Setting(this.contentEl).addButton(b => b.setButtonText("Add").setCta().onClick(submit));
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** Raw JSON editor for an .orgboard file. */
export class JsonEditModal extends Modal {
	constructor(app: App, private initial: string, private onSave: (text: string) => string | null) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText("Edit board JSON");
		const ta = this.contentEl.createEl("textarea", { cls: "mc2-json-editor" });
		ta.value = this.initial;
		ta.rows = 24;
		const err = this.contentEl.createDiv({ cls: "mc2-error" });
		new Setting(this.contentEl)
			.addButton(b => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton(b =>
				b.setButtonText("Save").setCta().onClick(() => {
					const problem = this.onSave(ta.value);
					if (problem) err.setText(problem);
					else this.close();
				}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** Pick a heading path from the organization tree. */
export class HeadingSuggestModal extends FuzzySuggestModal<TreeNode> {
	constructor(app: App, private nodes: TreeNode[], private onPick: (n: TreeNode) => void) {
		super(app);
		this.setPlaceholder("Pick a heading for the new column…");
	}

	getItems(): TreeNode[] {
		return this.nodes;
	}

	getItemText(n: TreeNode): string {
		return n.segments.map(s => s.text).join(" → ");
	}

	onChooseItem(n: TreeNode): void {
		this.onPick(n);
	}
}

/** Pick a card (keyboard recall insertion). */
export class CardSuggestModal extends FuzzySuggestModal<CardNode> {
	constructor(app: App, private cards: CardNode[], private onPick: (c: CardNode) => void) {
		super(app);
		this.setPlaceholder("Insert recall for card…");
	}

	getItems(): CardNode[] {
		return this.cards;
	}

	getItemText(c: CardNode): string {
		return [c.title, ...c.tags].join(" ") + " — " + c.hierarchy.segments.map(s => s.text).join(" → ");
	}

	onChooseItem(c: CardNode): void {
		this.onPick(c);
	}
}

export function flattenTree(root: TreeNode): TreeNode[] {
	const out: TreeNode[] = [];
	const walk = (n: TreeNode) => {
		if (n.slug) out.push(n);
		n.children.forEach(walk);
	};
	walk(root);
	return out;
}

/** Rename one heading path everywhere (settings → Headers). Shows a live preview before confirming. */
export class RenameHeadingModal extends Modal {
	private value: string;
	private timer: number | null = null;
	private generation = 0;
	private busy = false;

	constructor(
		app: App,
		private label: string,
		private current: string,
		private preview: (newText: string) => Promise<{ text: string; merges: boolean; empty: boolean }>,
		private onConfirm: (newText: string) => Promise<void>,
	) {
		super(app);
		this.value = current;
	}

	onOpen(): void {
		this.titleEl.setText("Rename heading everywhere");
		this.contentEl.createDiv({ cls: "mc2-muted", text: this.label });
		const previewEl = this.contentEl.createDiv({ cls: "mc2-rename-preview" });
		const mergeEl = this.contentEl.createDiv({ cls: "mc2-warning" });
		mergeEl.hide();
		let confirmBtn: { setDisabled: (d: boolean) => unknown } | null = null;

		const refresh = () => {
			if (this.timer) window.clearTimeout(this.timer);
			const name = this.value.trim();
			if (!name || name === this.current) {
				previewEl.setText(name ? "Type a new name." : "The name can't be empty.");
				mergeEl.hide();
				confirmBtn?.setDisabled(true);
				return;
			}
			previewEl.setText("Counting…");
			const gen = ++this.generation;
			const update = async () => {
				const p = await this.preview(name);
				if (gen !== this.generation) return;
				previewEl.setText(p.text);
				if (p.merges) {
					mergeEl.setText(`A heading "${name}" already exists at this level: the two will merge into one path.`);
					mergeEl.show();
				} else mergeEl.hide();
				confirmBtn?.setDisabled(p.empty);
			};
			this.timer = window.setTimeout(() => void update(), 250);
		};

		const confirm = async () => {
			const name = this.value.trim();
			if (this.busy || !name || name === this.current) return;
			this.busy = true;
			confirmBtn?.setDisabled(true);
			try {
				await this.onConfirm(name);
			} finally {
				this.busy = false;
				this.close();
			}
		};

		new Setting(this.contentEl).setName("New name").addText(t => {
			t.setValue(this.current).onChange(v => {
				this.value = v;
				refresh();
			});
			t.inputEl.addEventListener("keydown", e => {
				if (e.key === "Enter") void confirm();
			});
			window.setTimeout(() => {
				t.inputEl.focus();
				t.inputEl.select();
			}, 0);
		});
		this.contentEl.appendChild(previewEl);
		this.contentEl.appendChild(mergeEl);
		new Setting(this.contentEl)
			.addButton(b => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton(b => {
				confirmBtn = b;
				b.setButtonText("Rename").setCta().onClick(() => void confirm());
			});
		refresh();
	}

	onClose(): void {
		if (this.timer) window.clearTimeout(this.timer);
		this.generation++;
		this.contentEl.empty();
	}
}
