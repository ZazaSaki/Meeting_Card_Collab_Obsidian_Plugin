// Local persistence of Y.Docs in IndexedDB (y-indexeddb). Obsidian shares one IndexedDB origin
// between vaults, so database names are prefixed with the vault id.

import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import type { DocPersistence, DocStore } from "./SyncEngine";

export class IdbPersistence implements DocPersistence {
	constructor(private prefix: string) {}

	async open(name: string, doc: Y.Doc): Promise<DocStore> {
		const p = new IndexeddbPersistence(`${this.prefix}${name}`, doc);
		await p.whenSynced;
		return {
			getBase: async () => {
				const v: unknown = await p.get("base");
				return typeof v === "string" ? v : null;
			},
			setBase: async (text: string) => {
				await p.set("base", text);
			},
			getClients: async () => {
				const v: unknown = await p.get("clients");
				try {
					const ids: unknown = typeof v === "string" ? JSON.parse(v) : [];
					return Array.isArray(ids) ? ids.filter((n): n is number => typeof n === "number") : [];
				} catch {
					return [];
				}
			},
			setClients: async (ids: number[]) => {
				await p.set("clients", JSON.stringify(ids));
			},
			destroy: () => void p.destroy(),
		};
	}
}

/** Removes every IndexedDB database created for one vault + workspace (used by "Reset local sync state"). */
export async function clearIdb(prefix: string): Promise<number> {
	const idb = (window as { indexedDB?: IDBFactory & { databases?: () => Promise<{ name?: string }[]> } }).indexedDB;
	if (!idb?.databases) return 0;
	const dbs = await idb.databases();
	let n = 0;
	await Promise.all(dbs.filter(d => d.name?.startsWith(prefix)).map(d => new Promise<void>(resolve => {
		const req = idb.deleteDatabase(d.name as string);
		req.onsuccess = req.onerror = req.onblocked = () => {
			n++;
			resolve();
		};
	})));
	return n;
}
