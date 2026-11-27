// What a board view shows: the cards of each column for one preset (shared by the Obsidian board
// view and the web viewer, so both always agree).

import { BoardViewPreset, CardNode } from "../types";
import { assignColumn, cardsForPreset } from "./boardEngine";
import { FileDate, latestFile, PENDING_TOPICS, PendingSplit, splitPending } from "./pendingTopics";

/** Free-text card filter: "#tag" prefixes match tags (and #open / #closed), anything else title/description/tags/headings. */
export function cardMatches(c: CardNode, q: string): boolean {
	if (q.startsWith("#")) return c.tags.some(t => t.startsWith(q)) || (q.length > 1 && `#${c.status}`.startsWith(q));
	return (
		c.title.toLowerCase().includes(q) ||
		c.description.toLowerCase().includes(q) ||
		c.tags.some(t => t.includes(q)) ||
		c.hierarchy.segments.some(s => s.text.toLowerCase().includes(q))
	);
}

export interface BoardColumns {
	columns: Map<string, CardNode[]>;
	/** set for the "Pending topics" smart view */
	pending: PendingSplit | null;
}

export function boardColumns(
	allCards: CardNode[],
	preset: BoardViewPreset,
	fileDates: FileDate[],
	fileDate: (path: string) => string | null,
	query = "",
): BoardColumns {
	const out = new Map<string, CardNode[]>();
	preset.columns.forEach(c => out.set(c.id, []));
	const q = query.trim().toLowerCase();
	const cards = cardsForPreset(allCards, preset);
	if (preset.smart === PENDING_TOPICS) {
		const split = splitPending(cards, latestFile(fileDates), fileDate);
		const keep = (list: CardNode[]) => (q ? list.filter(c => cardMatches(c, q)) : list);
		const [todo, done] = preset.columns;
		if (todo) out.set(todo.id, keep(split.pending));
		if (done) out.set(done.id, keep(split.discussed));
		return { columns: out, pending: split };
	}
	for (const c of cards) {
		if (q && !cardMatches(c, q)) continue;
		const col = assignColumn(c, preset);
		if (col) out.get(col)?.push(c);
	}
	out.forEach(list => list.sort((a, b) => (b.lastUpdated ?? "").localeCompare(a.lastUpdated ?? "")));
	return { columns: out, pending: null };
}
