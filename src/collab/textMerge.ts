// Text merge helpers for the sync client (pure, no Yjs / Obsidian).

import { minimalChange } from "../core/diff";

/**
 * Three-way merge of two single-region edits made from the same `base`.
 * Returns the merged text, or null when both sides changed the same region differently.
 */
export function rebase3(base: string, local: string, remote: string): string | null {
	if (local === remote) return local;
	if (local === base) return remote;
	if (remote === base) return local;
	const l = minimalChange(base, local);
	const r = minimalChange(base, remote);
	if (!l) return remote;
	if (!r) return local;
	if (l.start === r.start && l.end === r.end && l.insert === r.insert) return remote;
	// non-overlapping regions (adjacent is fine; two insertions at the same point keep local first)
	if (l.end <= r.start) return base.slice(0, l.start) + l.insert + base.slice(l.end, r.start) + r.insert + base.slice(r.end);
	if (r.end <= l.start) return base.slice(0, r.start) + r.insert + base.slice(r.end, l.start) + l.insert + base.slice(l.end);
	return null;
}

const PALETTE = ["#e5484d", "#f76b15", "#ffc53d", "#46a758", "#12a594", "#0090ff", "#6e56cf", "#d6409f", "#8e4ec6", "#3e63dd"];

/** Stable cursor colour for a user name. */
export function userColor(name: string): { color: string; colorLight: string } {
	let h = 0;
	for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
	const color = PALETTE[h % PALETTE.length];
	return { color, colorLight: color + "33" };
}
