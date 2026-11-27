// Header manager (plan1 §A1): list every H1–H3 heading path of the minutes and rename one path
// everywhere. Pure text transforms, no Obsidian imports.
//
//  * A heading is identified by its FULL path slug ("aveiro/university-of-aveiro"), so the same
//    text under another parent is never touched.
//  * Code fences and front-matter are opaque (classifyLines).
//  * Renaming is idempotent: a second run finds nothing left to rename.

import { BoardScopeFilter, HeadingSegment, HierarchyPath, OrgBoardFileSchema } from "../types";
import { classifyLines, makeHierarchy, parseFile } from "./cardParser";
import { findTags, HEADING_RE, slugify } from "./syntax";
import { normalizeColumn, slugPath } from "./boardEngine";

export interface HeadingEntry {
	segments: HeadingSegment[];
	slug: string;
	text: string; // last segment text
	level: number; // last segment level
	occurrences: number; // heading lines with this path, across all files
	files: string[]; // files holding at least one occurrence
}

/** Aggregate already-parsed heading paths (e.g. ParsedFile.paths) by slug. */
export function aggregateHeadingPaths(files: { path: string; paths: HierarchyPath[] }[]): HeadingEntry[] {
	const bySlug = new Map<string, HeadingEntry>();
	for (const f of files) {
		for (const p of f.paths) {
			if (!p.slug) continue;
			let e = bySlug.get(p.slug);
			if (!e) {
				const last = p.segments[p.segments.length - 1];
				e = { segments: p.segments.map(s => ({ ...s })), slug: p.slug, text: last.text, level: last.level, occurrences: 0, files: [] };
				bySlug.set(p.slug, e);
			}
			e.occurrences++;
			if (!e.files.includes(f.path)) e.files.push(f.path);
		}
	}
	// tree order: compare segment by segment so "a/b" stays right below "a" (and before "a-c")
	const parts = (e: HeadingEntry) => e.slug.split("/");
	return [...bySlug.values()].sort((a, b) => {
		const pa = parts(a);
		const pb = parts(b);
		for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
			if (pa[i] !== pb[i]) return pa[i].localeCompare(pb[i]);
		}
		return pa.length - pb.length;
	});
}

export function listHeadingPaths(files: { path: string; text: string }[]): HeadingEntry[] {
	return aggregateHeadingPaths(files.map(f => ({ path: f.path, paths: parseFile(f.text, f.path).paths })));
}

function eolOf(text: string): string {
	return text.includes("\r\n") ? "\r\n" : "\n";
}

/** Rewrite the text of one heading line, keeping its level, its tags and any closing #'s. */
export function rewriteHeadingLine(line: string, newText: string): string {
	const m = line.match(HEADING_RE);
	if (!m) return line;
	const hashes = m[1];
	let rest = m[2];
	const closing = rest.match(/[ \t]+#+[ \t]*$/);
	const closingText = closing ? closing[0] : "";
	if (closing && closing.index !== undefined) rest = rest.slice(0, closing.index);
	const tags = findTags(rest).map(t => t.raw);
	const clean = newText.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
	return [hashes + " " + clean, ...tags].join(" ") + closingText;
}

/** Rename every heading line whose full H1–H3 path equals `target` (by slug). */
export function renameHeading(text: string, target: HeadingSegment[], newText: string): { text: string; count: number } {
	if (target.length === 0 || !newText.trim()) return { text, count: 0 };
	const want = makeHierarchy(target).slug;
	const lines = text.split(/\r?\n/);
	const info = classifyLines(lines);
	const stack: HeadingSegment[] = [];
	let count = 0;
	for (let i = 0; i < lines.length; i++) {
		const h = info[i].kind === "heading" ? info[i].heading : undefined;
		if (!h || h.level > 3) continue;
		while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
		// the stack keeps the ORIGINAL text so children of a renamed heading are still matched correctly
		stack.push({ level: h.level, text: h.text });
		if (makeHierarchy(stack).slug !== want) continue;
		const next = rewriteHeadingLine(lines[i], newText);
		if (next !== lines[i]) {
			lines[i] = next;
			count++;
		}
	}
	return count ? { text: lines.join(eolOf(text)), count } : { text, count: 0 };
}

const WIKILINK_RE = /\[\[([^\]|#]*)((?:#[^\]|#]+)+)(\|[^\]]*)?\]\]/g;

export interface LinkRenameOptions {
	/** Slugs of the renamed heading's ancestors, outermost first: `[[f#Parent#Old]]` only matches a known parent. */
	ancestors?: string[];
	/** Only rewrite links whose file part passes (the file part is "" for `[[#Old]]`). */
	shouldRewrite?: (linkPath: string) => boolean;
}

/**
 * Rewrite heading fragments `[[file#Old]]`, `[[file#Parent#Old]]` and `[[#Old]]` to the new name.
 * Block links (`#^card-…`) are left alone, so recall links are never touched.
 */
export function renameHeadingLinks(text: string, oldText: string, newText: string, opts: LinkRenameOptions = {}): { text: string; count: number } {
	const oldSlug = slugify(oldText);
	const clean = newText.replace(/[\r\n[\]|#^]+/g, " ").replace(/\s+/g, " ").trim();
	if (!oldSlug || !clean) return { text, count: 0 };
	const ancestors = opts.ancestors ?? [];
	const lines = text.split(/\r?\n/);
	const info = classifyLines(lines);
	let count = 0;
	for (let i = 0; i < lines.length; i++) {
		if (info[i].kind === "opaque" || !lines[i].includes("[[")) continue;
		const next = lines[i].replace(WIKILINK_RE, (whole, file: string, frags: string, alias: string | undefined) => {
			if (opts.shouldRewrite && !opts.shouldRewrite(file)) return whole;
			const parts = frags.split("#").slice(1);
			const last = parts.length - 1;
			if (parts[last].startsWith("^") || slugify(parts[last]) !== oldSlug) return whole;
			// earlier fragments must be ancestors of the renamed heading
			if (!parts.slice(0, last).every(p => ancestors.includes(slugify(p)))) return whole;
			if (parts[last].trim() === clean) return whole;
			parts[last] = clean;
			count++;
			return `[[${file}#${parts.join("#")}${alias ?? ""}]]`;
		});
		lines[i] = next;
	}
	return count ? { text: lines.join(eolOf(text)), count } : { text, count: 0 };
}

/** Slug of the path after renaming its last segment. */
export function renamedSlug(target: HeadingSegment[], newText: string): string {
	return makeHierarchy([...target.slice(0, -1), { level: target[target.length - 1].level, text: newText }]).slug;
}

/** Replace a slug prefix: "a/b/c" with old "a/b" → new "a/x" gives "a/x/c". Returns null when it doesn't apply. */
export function replaceSlugPrefix(slug: string, oldSlug: string, newSlug: string): string | null {
	if (slug === oldSlug) return newSlug;
	if (slug.startsWith(oldSlug + "/")) return newSlug + slug.slice(oldSlug.length);
	return null;
}

export interface BoardRenameResult {
	board: OrgBoardFileSchema;
	columns: number; // header columns rewritten
	filters: number; // scope filters rewritten
}

/** Rewrite header columns / scope filters of a board that point at the renamed path (or below it). */
export function renameInBoard(board: OrgBoardFileSchema, target: HeadingSegment[], newText: string): BoardRenameResult {
	const oldSlug = makeHierarchy(target).slug;
	const newSlug = renamedSlug(target, newText);
	const oldText = target[target.length - 1].text;
	let columns = 0;
	let filters = 0;
	if (oldSlug === newSlug && oldText === newText) return { board, columns, filters };
	const presets = board.presets.map(p => {
		const prefix = p.scopeFilter?.hierarchyPrefix;
		const cols = p.columns.map(c => {
			if (c.ruleType !== "header") return c;
			const raw = c.ruleValue.trim();
			const abs = normalizeColumn(c, prefix).ruleValue;
			let value: string | null = null;
			if (raw.startsWith("#")) {
				// "# Name" relative to the view's hierarchyPrefix: only the last segment can change here
				// (an ancestor rename is handled by rewriting the prefix below)
				if (abs === oldSlug) value = (raw.match(/^#+\s*/)?.[0] ?? "# ") + newText;
			} else {
				value = replaceSlugPrefix(slugPath(raw), oldSlug, newSlug);
			}
			if (value === null || value === c.ruleValue) return c;
			columns++;
			const title = c.title === oldText ? newText : c.title;
			return { ...c, ruleValue: value, title };
		});
		let scopeFilter: BoardScopeFilter | undefined = p.scopeFilter;
		if (scopeFilter) {
			const sf = { ...scopeFilter };
			let touched = false;
			if (sf.hierarchyPrefix) {
				const v = replaceSlugPrefix(slugPath(sf.hierarchyPrefix), oldSlug, newSlug);
				if (v !== null && v !== sf.hierarchyPrefix) {
					sf.hierarchyPrefix = v;
					touched = true;
				}
			}
			if (target.length === 1 && sf.topic && sf.topic.trim().toLowerCase() === oldText.toLowerCase()) {
				sf.topic = newText;
				touched = true;
			}
			if (touched) {
				filters++;
				scopeFilter = sf;
			}
		}
		return { ...p, columns: cols, scopeFilter };
	});
	if (columns === 0 && filters === 0) return { board, columns, filters };
	return { board: { ...board, presets }, columns, filters };
}

/** Rename an entry of a settings topic list (case-insensitive exact match). */
export function renameInList(list: string[], oldText: string, newText: string): { list: string[]; changed: boolean } {
	const lower = oldText.trim().toLowerCase();
	let changed = false;
	const out: string[] = [];
	for (const item of list) {
		const next = item.trim().toLowerCase() === lower ? newText.trim() : item;
		if (next !== item) changed = true;
		if (!out.some(o => o.toLowerCase() === next.toLowerCase())) out.push(next);
		else changed = true; // merged into an existing entry
	}
	return { list: changed ? out : list, changed };
}

export interface FileRenamePlan {
	path: string;
	headings: number;
	links: number;
	before: string;
	after: string;
}

export interface RenamePlan {
	files: FileRenamePlan[]; // only files that change
	headings: number;
	links: number;
	/** the new path already exists: the renamed headings merge with it */
	merges: boolean;
	newSlug: string;
	/** files that held the heading before the rename (link targets) */
	holders: string[];
}

/**
 * Dry run over every minutes file: what `renameHeading` + `renameHeadingLinks` would do.
 * Links are only rewritten when their file part points at a file that holds the heading
 * (`resolve(linkPath, sourcePath)` returns that file's path; "" link path = the same note).
 */
export function planHeadingRename(
	files: { path: string; text: string }[],
	target: HeadingSegment[],
	newText: string,
	resolve: (linkPath: string, sourcePath: string) => string | null = () => null,
): RenamePlan {
	const oldSlug = makeHierarchy(target).slug;
	const newSlug = renamedSlug(target, newText);
	const entries = listHeadingPaths(files);
	const holders = new Set(entries.find(e => e.slug === oldSlug)?.files ?? []);
	const merges = newSlug !== oldSlug && entries.some(e => e.slug === newSlug);
	const out: FileRenamePlan[] = [];
	let headings = 0;
	let links = 0;
	for (const f of files) {
		const r = renameInFile(f.path, f.text, target, newText, holders, resolve);
		if (r.headings || r.links) {
			out.push({ path: f.path, headings: r.headings, links: r.links, before: f.text, after: r.text });
			headings += r.headings;
			links += r.links;
		}
	}
	return { files: out, headings, links, merges, newSlug, holders: [...holders] };
}

/**
 * The whole per-file rename: headings, then heading links that point into `holders`
 * (files that hold the heading). Run on the CURRENT text at write time.
 */
export function renameInFile(
	path: string,
	text: string,
	target: HeadingSegment[],
	newText: string,
	holders: Set<string>,
	resolve: (linkPath: string, sourcePath: string) => string | null,
): { text: string; headings: number; links: number } {
	const h = renameHeading(text, target, newText);
	const l = renameHeadingLinks(h.text, target[target.length - 1].text, newText, {
		ancestors: target.slice(0, -1).map(s => slugify(s.text)),
		shouldRewrite: linkPath => {
			const dest = linkPath === "" ? path : resolve(linkPath, path);
			return dest !== null && holders.has(dest);
		},
	});
	return { text: l.text, headings: h.count, links: l.count };
}
