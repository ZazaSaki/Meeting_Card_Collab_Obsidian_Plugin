// Change log (plan1 §C1): one entry per operation, each file change stored as the minimal
// replacement (minimalChange) plus hashes of the whole file before/after — enough to undo later:
// undo = put `removed` back at [start, start + inserted.length) once the file hash equals `afterHash`.
// Pure: no Obsidian imports. Storage is JSONL (one entry per line).

import { minimalChange } from "./diff";

export type ChangeActor = "user" | "board" | "drawer" | "settings" | "auto";

export interface FileChange {
	path: string;
	start: number;
	end: number; // offset in the BEFORE text (exclusive)
	removed: string;
	inserted: string;
	beforeHash: string;
	afterHash: string;
}

export interface ChangeLogEntry {
	id: string;
	time: string; // ISO
	actor: ChangeActor;
	action: string; // "rename-heading" | "set-status" | "add-tag" | "move-card" | "ticket-sync" | ...
	summary: string;
	subject?: { cardId?: string; heading?: string };
	filesAffected: number;
	changes: FileChange[];
	/** extra human-readable details (settings changes, conflicts…) */
	details?: string[];
}

/** cyrb53: fast 53-bit string hash, hex. Not cryptographic; only detects "the file changed since". */
export function hashText(text: string): string {
	let h1 = 0xdeadbeef ^ text.length;
	let h2 = 0x41c6ce57 ^ text.length;
	for (let i = 0; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}

export function makeFileChange(path: string, before: string, after: string): FileChange | null {
	const c = minimalChange(before, after);
	if (!c) return null;
	return {
		path,
		start: c.start,
		end: c.end,
		removed: before.slice(c.start, c.end),
		inserted: c.insert,
		beforeHash: hashText(before),
		afterHash: hashText(after),
	};
}

export interface EntryMeta {
	actor: ChangeActor;
	action: string;
	summary: string;
	subject?: { cardId?: string; heading?: string };
}

export function makeEntry(
	meta: EntryMeta,
	writes: { path: string; before: string; after: string }[],
	opts: { now?: Date; id?: string; details?: string[] } = {},
): ChangeLogEntry | null {
	const changes = writes.map(w => makeFileChange(w.path, w.before, w.after)).filter((c): c is FileChange => c !== null);
	if (changes.length === 0) return null;
	const now = opts.now ?? new Date();
	const entry: ChangeLogEntry = {
		id: opts.id ?? `${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		time: now.toISOString(),
		actor: meta.actor,
		action: meta.action,
		summary: meta.summary,
		filesAffected: new Set(changes.map(c => c.path)).size,
		changes,
	};
	if (meta.subject) entry.subject = meta.subject;
	if (opts.details?.length) entry.details = opts.details;
	return entry;
}

// ---------- undo support (no UI yet) ----------

/** True when `current` is exactly the text the change produced (safe to revert). */
export function canRevert(change: FileChange, current: string): boolean {
	return hashText(current) === change.afterHash;
}

/** The text before the change. Only valid when canRevert(change, current). */
export function revertChange(change: FileChange, current: string): string {
	return current.slice(0, change.start) + change.removed + current.slice(change.start + change.inserted.length);
}

// ---------- JSONL ----------

export function serializeEntry(e: ChangeLogEntry): string {
	return JSON.stringify(e) + "\n";
}

/** Parse a JSONL log; malformed lines (e.g. a torn last write) are skipped. Oldest first. */
export function parseLog(text: string): ChangeLogEntry[] {
	const out: ChangeLogEntry[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const e = JSON.parse(line) as Partial<ChangeLogEntry> | null;
			if (e && typeof e.id === "string" && typeof e.time === "string" && Array.isArray(e.changes)) out.push(e as ChangeLogEntry);
		} catch {
			/* skip */
		}
	}
	return out;
}

export interface RotationLimits {
	maxEntries: number;
	maxBytes: number;
}

export const DEFAULT_ROTATION: RotationLimits = { maxEntries: 5000, maxBytes: 5 * 1024 * 1024 };

function byteLength(s: string): number {
	return new TextEncoder().encode(s).length;
}

/**
 * Keep only the newest entries within the limits. Returns null when nothing needs to go.
 * Always keeps at least the newest entry, even if it alone exceeds maxBytes.
 */
export function rotateLog(text: string, limits: RotationLimits = DEFAULT_ROTATION): string | null {
	if (byteLength(text) <= limits.maxBytes && text.split("\n").filter(l => l.trim()).length <= limits.maxEntries) return null;
	const lines = text.split("\n").filter(l => l.trim());
	const kept: string[] = [];
	let bytes = 0;
	for (let i = lines.length - 1; i >= 0 && kept.length < limits.maxEntries; i--) {
		const b = byteLength(lines[i]) + 1;
		if (kept.length > 0 && bytes + b > limits.maxBytes) break;
		kept.push(lines[i]);
		bytes += b;
	}
	return kept.reverse().join("\n") + "\n";
}
