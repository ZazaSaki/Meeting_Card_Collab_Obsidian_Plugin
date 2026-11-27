// Minimal, disk-backed stand-in for the Obsidian API: just what src/sync, src/store and the change
// log use. Every vault operation reads/writes real files under `root`, so the same code can run
// against a temp copy of the fixtures or the trial vault (never a real vault).

import * as fs from "fs";
import * as nodePath from "path";

export interface EventRef {
	name: string;
	cb: (...data: unknown[]) => unknown;
}

export class Events {
	private handlers: EventRef[] = [];
	on(name: string, cb: (...data: any[]) => unknown): EventRef {
		const ref = { name, cb };
		this.handlers.push(ref);
		return ref;
	}
	off(name: string, cb: (...data: unknown[]) => unknown): void {
		this.handlers = this.handlers.filter(h => !(h.name === name && h.cb === cb));
	}
	offref(ref: EventRef): void {
		this.handlers = this.handlers.filter(h => h !== ref);
	}
	trigger(name: string, ...data: unknown[]): void {
		for (const h of [...this.handlers]) if (h.name === name) h.cb(...data);
	}
}

export class TAbstractFile {
	constructor(public path: string) {}
	get name(): string {
		return nodePath.posix.basename(this.path);
	}
	parent: TFolder | null = null;
}

export class TFile extends TAbstractFile {
	stat = { ctime: Date.now(), mtime: Date.now(), size: 0 };
	get extension(): string {
		const n = this.name;
		const i = n.lastIndexOf(".");
		return i === -1 ? "" : n.slice(i + 1);
	}
	get basename(): string {
		const n = this.name;
		const i = n.lastIndexOf(".");
		return i === -1 ? n : n.slice(0, i);
	}
}

export class TFolder extends TAbstractFile {
	children: TAbstractFile[] = [];
}

export const notices: string[] = [];
export class Notice {
	noticeEl = { createEl: () => ({}) };
	constructor(message: string | DocumentFragment, _timeout?: number) {
		notices.push(typeof message === "string" ? message : "[fragment]");
	}
	hide(): void {}
	setMessage(m: string): this {
		notices.push(m);
		return this;
	}
}

export class MarkdownView {
	file: TFile | null = null;
	editor: any;
	leaf: any;
}

export class Modal {
	constructor(public app: App) {}
	open(): void {}
	close(): void {}
}
export class Setting {}
export class Plugin {}
export class Component {}
export const editorInfoField = {};

export function normalizePath(p: string): string {
	return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "") || "/";
}

class Adapter {
	constructor(private root: string) {}
	private abs(p: string) {
		return nodePath.join(this.root, p);
	}
	async exists(p: string) {
		return fs.existsSync(this.abs(p));
	}
	async read(p: string) {
		return fs.readFileSync(this.abs(p), "utf8");
	}
	async write(p: string, data: string) {
		fs.mkdirSync(nodePath.dirname(this.abs(p)), { recursive: true });
		fs.writeFileSync(this.abs(p), data);
	}
	async append(p: string, data: string) {
		fs.mkdirSync(nodePath.dirname(this.abs(p)), { recursive: true });
		fs.appendFileSync(this.abs(p), data);
	}
	async stat(p: string) {
		const s = fs.statSync(this.abs(p));
		return { size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs, type: "file" };
	}
	async remove(p: string) {
		fs.rmSync(this.abs(p));
	}
}

export class Vault extends Events {
	adapter: Adapter;
	/** number of write calls, per path (tests use it to prove "no further writes") */
	writes = new Map<string, number>();
	constructor(public root: string) {
		super();
		this.adapter = new Adapter(root);
	}
	private walk(dir = ""): string[] {
		const out: string[] = [];
		for (const e of fs.readdirSync(nodePath.join(this.root, dir), { withFileTypes: true })) {
			if (e.name.startsWith(".")) continue;
			const rel = dir ? dir + "/" + e.name : e.name;
			if (e.isDirectory()) out.push(...this.walk(rel));
			else out.push(rel);
		}
		return out;
	}
	getFiles(): TFile[] {
		return this.walk().map(p => new TFile(p));
	}
	getMarkdownFiles(): TFile[] {
		return this.getFiles().filter(f => f.extension === "md");
	}
	getAbstractFileByPath(p: string): TAbstractFile | null {
		const abs = nodePath.join(this.root, p);
		if (!fs.existsSync(abs)) return null;
		return fs.statSync(abs).isDirectory() ? new TFolder(p) : new TFile(p);
	}
	async read(f: TFile) {
		return fs.readFileSync(nodePath.join(this.root, f.path), "utf8");
	}
	async cachedRead(f: TFile) {
		return this.read(f);
	}
	async modify(f: TFile, data: string) {
		fs.writeFileSync(nodePath.join(this.root, f.path), data);
		this.writes.set(f.path, (this.writes.get(f.path) ?? 0) + 1);
		this.trigger("modify", f);
	}
	async process(f: TFile, fn: (data: string) => string) {
		const before = await this.read(f);
		const after = fn(before);
		if (after !== before) await this.modify(f, after);
		return after;
	}
	async create(p: string, data: string) {
		fs.mkdirSync(nodePath.dirname(nodePath.join(this.root, p)), { recursive: true });
		fs.writeFileSync(nodePath.join(this.root, p), data);
		const f = new TFile(p);
		this.trigger("create", f);
		return f;
	}
	async createFolder(p: string) {
		fs.mkdirSync(nodePath.join(this.root, p), { recursive: true });
	}
}

export class App {
	vault: Vault;
	workspace = Object.assign(new Events(), {
		getLeavesOfType: (_t: string): any[] => [],
		getActiveViewOfType: () => null,
		getMostRecentLeaf: () => null,
		onLayoutReady: (cb: () => void) => cb(),
	});
	metadataCache: Events & { getFirstLinkpathDest(link: string, source: string): TFile | null };
	constructor(root: string) {
		this.vault = new Vault(root);
		const vault = this.vault;
		this.metadataCache = Object.assign(new Events(), {
			getFirstLinkpathDest(link: string, _source: string): TFile | null {
				const want = link.replace(/\.md$/, "");
				return vault.getMarkdownFiles().find(f => f.basename === want || f.path.replace(/\.md$/, "") === want) ?? null;
			},
		});
	}
}
