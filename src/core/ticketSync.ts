// Ticket identity consistency (plan1 §B2). Pure planner, no Obsidian imports.
//
// A card ("ticket") is mentioned by its origin title line and by every recall line in later
// meetings. Its identity attributes are: heading path, status, operational tags and title.
// When the user changes one of them on ONE mention, every other mention of the same id is
// brought in line — the origin and all recalls, earlier ones included, in every file.
//
//  * Only mentions in files the user just edited are compared (prev → next snapshot).
//  * A mention that is new (no previous state) never propagates: it was just inserted.
//  * Tags are diffed, not replaced: unrelated tags on other mentions survive.
//  * Heading: a mention whose path changed while its OLD path still exists in the file was moved
//    (propagate). When the old path is gone, the heading line itself was edited — a rename,
//    which is feature A, not a ticket move (don't propagate).
//  * Several mentions of one card changed at once (e.g. a sync from another device): the newest
//    one (recall timestamp; the origin counts as its meeting date) wins, and a conflict is reported.
//  * No loops: actions are only emitted for mentions whose CURRENT state differs, so applying a
//    plan and planning again yields nothing.

import { CardStatus, HeadingSegment, ParsedFile } from "../types";
import { makeHierarchy } from "./cardParser";
import {
	addRecallTag,
	addTag,
	CardNotFoundError,
	moveCardToHeading,
	moveRecallToHeading,
	RecallNotFoundError,
	RecallRef,
	removeRecallTag,
	removeTag,
	setRecallAlias,
	setRecallStatus,
	setStatus,
	setTitle,
} from "./mutations";
import { dateFromFileName, sanitizeAlias } from "./syntax";

export interface Mention {
	cardId: string;
	file: string;
	kind: "origin" | "recall";
	/** stable across edits: id + file + (recall timestamp & ordinal | origin ordinal) */
	key: string;
	ref: RecallRef | null; // recalls only
	line: number;
	endLine: number;
	slug: string;
	segments: HeadingSegment[];
	/** recalls: "closed" when the line carries #closed-card, else "open" */
	status: CardStatus;
	tags: string[]; // operational, sorted
	/** origin title, or the recall link alias (null: recall without alias = no opinion) */
	title: string | null;
	/** for "newest wins": recall timestamp, origin = its meeting date */
	time: string;
}

export interface FileSnapshot {
	path: string;
	mentions: Mention[];
	slugs: Set<string>; // every H1–H3 path in the file
}

export type Snapshot = Map<string, FileSnapshot>;

export function snapshotFile(parsed: ParsedFile): FileSnapshot {
	const mentions: Mention[] = [];
	const originCount = new Map<string, number>();
	for (const c of parsed.cards) {
		if (!c.id) continue;
		const n = originCount.get(c.id) ?? 0;
		originCount.set(c.id, n + 1);
		mentions.push({
			cardId: c.id,
			file: parsed.path,
			kind: "origin",
			key: `${c.id}|${parsed.path}|o|${n}`,
			ref: null,
			line: c.titleLine,
			endLine: c.endLine,
			slug: c.hierarchy.slug,
			segments: c.hierarchy.segments,
			status: c.status,
			tags: [...c.tags].sort(),
			title: c.title,
			time: dateFromFileName(parsed.path) ?? "",
		});
	}
	const recallCount = new Map<string, number>();
	for (const r of parsed.recalls) {
		const k = `${r.cardId}|${r.timestamp ?? ""}`;
		const n = recallCount.get(k) ?? 0;
		recallCount.set(k, n + 1);
		mentions.push({
			cardId: r.cardId,
			file: parsed.path,
			kind: "recall",
			key: `${r.cardId}|${parsed.path}|r|${r.timestamp ?? ""}|${n}`,
			ref: { timestamp: r.timestamp, ordinal: n },
			line: r.line,
			endLine: r.endLine,
			slug: r.hierarchy.slug,
			segments: r.hierarchy.segments,
			status: r.closes ? "closed" : "open",
			tags: [...r.tags].sort(),
			title: r.alias,
			time: r.timestamp ?? "",
		});
	}
	return { path: parsed.path, mentions, slugs: new Set(parsed.paths.map(p => p.slug)) };
}

export function snapshotMentions(files: ParsedFile[]): Snapshot {
	return new Map(files.map(f => [f.path, snapshotFile(f)]));
}

export function mentionsById(s: Snapshot): Map<string, Mention[]> {
	const out = new Map<string, Mention[]>();
	s.forEach(f => {
		for (const m of f.mentions) {
			const list = out.get(m.cardId);
			if (list) list.push(m);
			else out.set(m.cardId, [m]);
		}
	});
	return out;
}

/** Same identity attributes and positions-insensitive: used to detect "this file's mentions changed". */
export function sameMentions(a: FileSnapshot | undefined, b: FileSnapshot | undefined): boolean {
	if (!a || !b) return a === b;
	if (a.mentions.length !== b.mentions.length) return false;
	const sig = (m: Mention) => [m.key, m.slug, m.status, m.tags.join(" "), m.title ?? "\u0000"].join("\u0001");
	const sa = a.mentions.map(sig).sort();
	const sb = b.mentions.map(sig).sort();
	return sa.every((x, i) => x === sb[i]);
}

/** Mentions whose identity attributes differ from the previous snapshot (new mentions excluded). */
export function changedMentions(prev: FileSnapshot | undefined, next: FileSnapshot | undefined): Mention[] {
	if (!prev || !next) return [];
	const before = new Map(prev.mentions.map(m => [m.key, m]));
	return next.mentions.filter(m => {
		const p = before.get(m.key);
		return p && (p.slug !== m.slug || p.status !== m.status || p.tags.join(" ") !== m.tags.join(" ") || (p.title ?? "") !== (m.title ?? ""));
	});
}

// ---------- plan ----------

export interface MentionTarget {
	cardId: string;
	file: string;
	kind: "origin" | "recall";
	ref: RecallRef | null;
	key: string;
}

export type SyncAction =
	| { type: "set-status"; target: MentionTarget; status: CardStatus }
	| { type: "add-tag"; target: MentionTarget; tag: string }
	| { type: "remove-tag"; target: MentionTarget; tag: string }
	| { type: "set-title"; target: MentionTarget; title: string }
	| { type: "move-to-heading"; target: MentionTarget; segments: HeadingSegment[] };

export interface CardSyncPlan {
	cardId: string;
	title: string;
	/** what changed, for humans: ["#urgent added", "closed"] */
	changes: string[];
	actions: SyncAction[];
	conflicts: string[];
	mentions: number; // mentions that get at least one action
	files: number; // files those mentions live in
}

interface Delta {
	m: Mention;
	status?: CardStatus;
	added: string[];
	removed: string[];
	title?: string;
	move?: HeadingSegment[];
}

function targetOf(m: Mention): MentionTarget {
	return { cardId: m.cardId, file: m.file, kind: m.kind, ref: m.ref, key: m.key };
}

function label(m: Mention): string {
	return m.kind === "origin" ? `the card in ${m.file}` : `the recall of ${m.time || "?"} in ${m.file}`;
}

function sameTitle(a: string | null, b: string | null): boolean {
	return sanitizeAlias(a ?? "") === sanitizeAlias(b ?? "");
}

/**
 * @param prev   snapshot before the user's edit (may include vanished mentions kept as "ghosts")
 * @param next   current snapshot of every file
 * @param changedFiles files the user just finished editing; only their mentions are sources
 */
export function planTicketSync(prev: Snapshot, next: Snapshot, changedFiles: Iterable<string>): CardSyncPlan[] {
	const deltas = new Map<string, Delta[]>();
	for (const file of changedFiles) {
		const p = prev.get(file);
		const n = next.get(file);
		if (!p || !n) continue;
		const before = new Map(p.mentions.map(m => [m.key, m]));
		for (const m of n.mentions) {
			const old = before.get(m.key);
			if (!old) continue;
			const d: Delta = {
				m,
				added: m.tags.filter(t => !old.tags.includes(t)),
				removed: old.tags.filter(t => !m.tags.includes(t)),
			};
			if (old.status !== m.status) d.status = m.status;
			if (m.title !== null && old.title !== null && !sameTitle(old.title, m.title)) d.title = m.title;
			// moved only when the old path still exists in the file (else the heading itself was edited)
			if (old.slug !== m.slug && m.segments.length > 0 && n.slugs.has(old.slug)) d.move = m.segments;
			if (d.status || d.added.length || d.removed.length || d.title !== undefined || d.move) {
				const list = deltas.get(m.cardId);
				if (list) list.push(d);
				else deltas.set(m.cardId, [d]);
			}
		}
	}
	if (deltas.size === 0) return [];

	const all = mentionsById(next);
	const plans: CardSyncPlan[] = [];
	for (const [cardId, ds] of deltas) {
		// oldest first, so the newest assignment below wins
		ds.sort((a, b) => a.m.time.localeCompare(b.m.time) || (a.m.kind === b.m.kind ? 0 : a.m.kind === "origin" ? -1 : 1));
		const conflicts: string[] = [];
		const pick = <T>(get: (d: Delta) => T | undefined, eq: (a: T, b: T) => boolean, what: string, show: (v: T) => string): T | undefined => {
			let win: { v: T; d: Delta } | undefined;
			for (const d of ds) {
				const v = get(d);
				if (v === undefined) continue;
				if (win && !eq(win.v, v)) {
					conflicts.push(`${what}: ${label(d.m)} (${show(v)}) wins over ${label(win.d.m)} (${show(win.v)})`);
				}
				win = { v, d };
			}
			return win?.v;
		};
		const status = pick(d => d.status, (a, b) => a === b, "status", v => v);
		const title = pick(d => d.title, (a, b) => sameTitle(a, b), "title", v => `"${v}"`);
		const move = pick(
			d => d.move,
			(a, b) => makeHierarchy(a).slug === makeHierarchy(b).slug,
			"heading",
			v => v.map(s => s.text).join(" › "),
		);
		const tagOps = new Map<string, { add: boolean; d: Delta }>();
		for (const d of ds) {
			for (const [tags, add] of [[d.added, true], [d.removed, false]] as const) {
				for (const t of tags) {
					const prevOp = tagOps.get(t);
					if (prevOp && prevOp.add !== add) {
						conflicts.push(`${t}: ${label(d.m)} (${add ? "added" : "removed"}) wins over ${label(prevOp.d.m)} (${prevOp.add ? "added" : "removed"})`);
					}
					tagOps.set(t, { add, d });
				}
			}
		}

		const actions: SyncAction[] = [];
		const touched = new Set<string>();
		const moveSlug = move ? makeHierarchy(move).slug : null;
		for (const m of all.get(cardId) ?? []) {
			const target = targetOf(m);
			const before = actions.length;
			if (status && m.status !== status) actions.push({ type: "set-status", target, status });
			for (const [tag, op] of tagOps) {
				if (op.add && !m.tags.includes(tag)) actions.push({ type: "add-tag", target, tag });
				if (!op.add && m.tags.includes(tag)) actions.push({ type: "remove-tag", target, tag });
			}
			if (title !== undefined && !sameTitle(m.title, title)) actions.push({ type: "set-title", target, title });
			if (move && moveSlug && m.slug !== moveSlug && !m.slug.startsWith(moveSlug + "/")) {
				actions.push({ type: "move-to-heading", target, segments: move });
			}
			if (actions.length > before) touched.add(m.key);
		}

		const changes: string[] = [];
		if (status) changes.push(status === "closed" ? "closed" : "re-opened");
		for (const [tag, op] of tagOps) changes.push(`${tag} ${op.add ? "added" : "removed"}`);
		if (title !== undefined) changes.push(`title → "${title}"`);
		if (move) changes.push(`moved to ${move.map(s => s.text).join(" › ")}`);

		if (actions.length === 0) continue;
		const files = new Set(actions.map(a => a.target.file));
		const origin = (all.get(cardId) ?? []).find(m => m.kind === "origin");
		plans.push({
			cardId,
			title: origin?.title ?? ds[ds.length - 1].m.title ?? cardId,
			changes,
			actions,
			conflicts,
			mentions: touched.size,
			files: files.size,
		});
	}
	return plans;
}

export function describePlan(p: CardSyncPlan): string {
	return `${p.changes.join(", ")} on ^${p.cardId} → ${p.mentions} mention${p.mentions === 1 ? "" : "s"}, ${p.files} file${p.files === 1 ? "" : "s"}`;
}

// ---------- apply ----------

function applyOne(text: string, a: SyncAction): string {
	const { cardId, ref, kind } = a.target;
	if (kind === "origin") {
		switch (a.type) {
			case "set-status":
				return setStatus(text, cardId, a.status);
			case "add-tag":
				return addTag(text, cardId, a.tag);
			case "remove-tag":
				return removeTag(text, cardId, a.tag);
			case "set-title":
				return setTitle(text, cardId, a.title);
			case "move-to-heading":
				return moveCardToHeading(text, cardId, a.segments);
		}
	}
	const r = ref ?? { timestamp: null, ordinal: 0 };
	switch (a.type) {
		case "set-status":
			return setRecallStatus(text, cardId, r, a.status);
		case "add-tag":
			return addRecallTag(text, cardId, r, a.tag);
		case "remove-tag":
			return removeRecallTag(text, cardId, r, a.tag);
		case "set-title":
			return setRecallAlias(text, cardId, r, a.title);
		case "move-to-heading":
			return moveRecallToHeading(text, cardId, r, a.segments);
	}
}

/**
 * Apply every action that targets `file` to its CURRENT text (mentions are re-located by id and
 * timestamp). Line edits run before moves. A mention that has disappeared meanwhile is skipped.
 */
export function applySyncActions(text: string, file: string, actions: SyncAction[]): { text: string; skipped: number } {
	const mine = actions.filter(a => a.target.file === file);
	const ordered = [...mine.filter(a => a.type !== "move-to-heading"), ...mine.filter(a => a.type === "move-to-heading")];
	let out = text;
	let skipped = 0;
	for (const a of ordered) {
		try {
			out = applyOne(out, a);
		} catch (e) {
			if (e instanceof CardNotFoundError || e instanceof RecallNotFoundError) skipped++;
			else throw e;
		}
	}
	return { text: out, skipped };
}
