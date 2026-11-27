// VaultAdapter over Obsidian's Vault API.

import { App, normalizePath, TFile, TFolder } from "obsidian";
import type { VaultAdapter } from "./SyncEngine";

export class ObsidianVault implements VaultAdapter {
	constructor(private app: App) {}

	listFiles(): string[] {
		return this.app.vault.getFiles().map(f => f.path);
	}

	async read(path: string): Promise<string | null> {
		const f = this.app.vault.getAbstractFileByPath(path);
		if (!(f instanceof TFile)) return null;
		return this.app.vault.read(f);
	}

	async write(path: string, text: string): Promise<void> {
		const p = normalizePath(path);
		const f = this.app.vault.getAbstractFileByPath(p);
		if (f instanceof TFile) {
			await this.app.vault.process(f, () => text);
			return;
		}
		const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
		if (dir && !(this.app.vault.getAbstractFileByPath(dir) instanceof TFolder)) {
			await this.app.vault.createFolder(dir).catch(() => undefined);
		}
		await this.app.vault.create(p, text);
	}

	exists(path: string): boolean {
		return !!this.app.vault.getAbstractFileByPath(normalizePath(path));
	}

	async trash(path: string): Promise<void> {
		const f = this.app.vault.getAbstractFileByPath(path);
		if (f) await this.app.vault.trash(f, false);
	}

	async rename(from: string, to: string): Promise<void> {
		const f = this.app.vault.getAbstractFileByPath(from);
		if (!f) return;
		const dir = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : "";
		if (dir && !(this.app.vault.getAbstractFileByPath(dir) instanceof TFolder)) {
			await this.app.vault.createFolder(dir).catch(() => undefined);
		}
		await this.app.vault.rename(f, to);
	}
}
