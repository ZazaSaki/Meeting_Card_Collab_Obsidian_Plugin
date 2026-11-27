// File-system VaultAdapter for the headless sync tests. Like Obsidian, it reports its own writes
// back as "modify"/"create" events (asynchronously), so the engine's echo handling is exercised.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { SyncEngine, VaultAdapter } from "../src/collab/SyncEngine";

export class FsVault implements VaultAdapter {
	engine: SyncEngine | null = null;
	writes = 0;

	constructor(readonly root: string) {}

	private full(p: string) {
		return join(this.root, ...p.split("/"));
	}

	private emit(kind: "modify" | "create" | "delete", path: string) {
		setTimeout(() => {
			const e = this.engine;
			if (!e) return;
			if (kind === "modify") void e.onLocalModify(path);
			if (kind === "create") void e.onLocalCreate(path);
			if (kind === "delete") void e.onLocalDelete(path);
		}, 5);
	}

	listFiles(): string[] {
		const out: string[] = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				if (name.startsWith(".")) continue;
				const f = join(dir, name);
				if (statSync(f).isDirectory()) walk(f);
				else out.push(relative(this.root, f).split(sep).join("/"));
			}
		};
		if (existsSync(this.root)) walk(this.root);
		return out.sort();
	}

	async read(path: string): Promise<string | null> {
		const f = this.full(path);
		return existsSync(f) ? readFileSync(f, "utf8") : null;
	}

	async write(path: string, text: string): Promise<void> {
		const f = this.full(path);
		const existed = existsSync(f);
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, text);
		this.writes++;
		this.emit(existed ? "modify" : "create", path);
	}

	exists(path: string): boolean {
		return existsSync(this.full(path));
	}

	async trash(path: string): Promise<void> {
		const target = join(this.root, ".trash", ...path.split("/"));
		mkdirSync(dirname(target), { recursive: true });
		renameSync(this.full(path), target);
		this.emit("delete", path);
	}

	async rename(from: string, to: string): Promise<void> {
		mkdirSync(dirname(this.full(to)), { recursive: true });
		renameSync(this.full(from), this.full(to));
		setTimeout(() => void this.engine?.onLocalRename(from, to), 5);
	}

	// ---------- "user" actions (what a person would do in Obsidian / another editor) ----------

	userWrite(path: string, text: string) {
		const f = this.full(path);
		const existed = existsSync(f);
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, text);
		this.emit(existed ? "modify" : "create", path);
	}

	userRead(path: string): string | null {
		const f = this.full(path);
		return existsSync(f) ? readFileSync(f, "utf8") : null;
	}

	async userDelete(path: string) {
		await this.trash(path);
	}

	async userRename(from: string, to: string) {
		await this.rename(from, to);
	}
}
