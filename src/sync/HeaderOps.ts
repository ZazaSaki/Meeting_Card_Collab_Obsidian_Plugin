// Header manager glue (plan1 §A2): rename one heading path in every minutes file, in the
// .orgboard header columns and in the topic lists of the settings — as ONE change-log operation.

import { App, TFile } from "obsidian";
import { aggregateHeadingPaths, HeadingEntry, planHeadingRename, renameInBoard, renameInFile, renameInList, RenamePlan } from "../core/headingRename";
import { parseBoardFile, serializeBoard } from "../core/boardFile";
import { HeadingSegment } from "../types";
import { VaultCardStore } from "../store/VaultCardStore";
import { MarkdownMutator } from "./MarkdownMutator";

export interface TopicLists {
	priorityBeforeCities: string[];
	cities: string[];
	priorityAfterCities: string[];
}

export const LIST_LABELS: Record<keyof TopicLists, string> = {
	priorityBeforeCities: "Organizations",
	cities: "Sectors",
	priorityAfterCities: "Important topics",
};

export interface HeaderOpsHost {
	getLists(): TopicLists;
	saveLists(lists: TopicLists): Promise<void>;
	/** Rebuild the Topics index (and anything else derived from headings). */
	afterRename(): Promise<void>;
}

export interface RenamePreview {
	plan: RenamePlan;
	boards: { path: string; columns: number; filters: number }[];
	lists: (keyof TopicLists)[];
}

export interface RenameResult {
	headings: number;
	links: number;
	files: number;
	boards: number;
	lists: (keyof TopicLists)[];
}

const BOARD_EXT = "orgboard";

export class HeaderOps {
	constructor(
		private app: App,
		private store: VaultCardStore,
		private mutator: MarkdownMutator,
		private host: HeaderOpsHost,
	) {}

	/** Every H1–H3 path of the indexed minutes. */
	entries(): HeadingEntry[] {
		const files = this.store
			.getIndexedPaths()
			.map(path => ({ path, paths: this.store.getParsed(path)?.parsed.paths ?? [] }));
		return aggregateHeadingPaths(files);
	}

	private async minutesTexts(): Promise<{ path: string; text: string }[]> {
		const files = this.app.vault.getMarkdownFiles().filter(f => this.store.inScope(f.path));
		return Promise.all(files.map(async f => ({ path: f.path, text: await this.mutator.readText(f) })));
	}

	private boardFiles(): TFile[] {
		return this.app.vault.getFiles().filter(f => f.extension === BOARD_EXT);
	}

	private resolve = (linkPath: string, source: string): string | null =>
		this.app.metadataCache.getFirstLinkpathDest(linkPath, source)?.path ?? null;

	async preview(target: HeadingSegment[], newText: string): Promise<RenamePreview> {
		const plan = planHeadingRename(await this.minutesTexts(), target, newText, this.resolve);
		const boards: RenamePreview["boards"] = [];
		for (const f of this.boardFiles()) {
			const parsed = parseBoardFile(await this.app.vault.read(f));
			if (!parsed.ok) continue;
			const r = renameInBoard(parsed.board, target, newText);
			if (r.columns || r.filters) boards.push({ path: f.path, columns: r.columns, filters: r.filters });
		}
		const lists = this.host.getLists();
		const oldText = target[target.length - 1].text;
		const changedLists = (Object.keys(LIST_LABELS) as (keyof TopicLists)[]).filter(k => renameInList(lists[k], oldText, newText).changed);
		return { plan, boards, lists: changedLists };
	}

	async renameEverywhere(target: HeadingSegment[], newText: string): Promise<RenameResult> {
		const oldText = target[target.length - 1].text;
		const pathLabel = target.map(s => s.text).join(" › ");
		const result: RenameResult = { headings: 0, links: 0, files: 0, boards: 0, lists: [] };
		const preview = await this.preview(target, newText);
		const holders = new Set(preview.plan.holders);

		await this.mutator.operation(
			{
				actor: "settings",
				action: "rename-heading",
				summary: `Rename heading "${pathLabel}" → "${newText}"`,
				subject: { heading: preview.plan.newSlug },
			},
			async op => {
				for (const f of preview.plan.files) {
					let headings = 0;
					let links = 0;
					const changed = await this.mutator.apply(f.path, text => {
						const r = renameInFile(f.path, text, target, newText, holders, this.resolve);
						headings = r.headings;
						links = r.links;
						return r.text;
					}, { op, undoable: true });
					if (changed) {
						result.files++;
						result.headings += headings;
						result.links += links;
					}
				}
				for (const b of preview.boards) {
					const changed = await this.mutator.apply(b.path, text => {
						const parsed = parseBoardFile(text);
						if (!parsed.ok) return text;
						const r = renameInBoard(parsed.board, target, newText);
						return r.columns || r.filters ? serializeBoard(r.board) : text;
					}, { op });
					if (changed) result.boards++;
				}
				const lists = { ...this.host.getLists() };
				for (const k of preview.lists) {
					const r = renameInList(lists[k], oldText, newText);
					if (r.changed) {
						lists[k] = r.list;
						result.lists.push(k);
					}
				}
				if (result.lists.length) {
					await this.host.saveLists(lists);
					op.note(`Topic list${result.lists.length > 1 ? "s" : ""} ${result.lists.map(k => `"${LIST_LABELS[k]}"`).join(", ")}: "${oldText}" → "${newText}"`);
				}
				if (preview.plan.merges) op.note(`Merged into the existing heading path ${preview.plan.newSlug}`);
				op.note(`${result.headings} heading(s), ${result.links} link(s), ${result.boards} board file(s)`);
			},
		);

		await this.store.reindexAll();
		await this.host.afterRename();
		return result;
	}
}

/** Human preview line for the rename modal. */
export function describePreview(p: RenamePreview): string {
	const parts: string[] = [];
	const nFiles = p.plan.files.filter(f => f.headings > 0).length;
	parts.push(`Will change ${p.plan.headings} heading${p.plan.headings === 1 ? "" : "s"} in ${nFiles} file${nFiles === 1 ? "" : "s"}`);
	parts.push(`${p.plan.links} link${p.plan.links === 1 ? "" : "s"}`);
	const cols = p.boards.reduce((n, b) => n + b.columns, 0);
	const filters = p.boards.reduce((n, b) => n + b.filters, 0);
	parts.push(`${cols} board column${cols === 1 ? "" : "s"}`);
	if (filters) parts.push(`${filters} board view filter${filters === 1 ? "" : "s"}`);
	if (p.lists.length) parts.push(`topic list${p.lists.length > 1 ? "s" : ""} ${p.lists.map(k => `'${LIST_LABELS[k]}'`).join(", ")}`);
	return parts.join("; ") + ".";
}
