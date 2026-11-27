// Meeting Composer v1 heading parser: builds the topic tree and the topic / tag history shown by the
// Topics sidebar and the Results view. Pure: it works on Markdown text handed in by the plugin.
//
// The tree is a nested dictionary keyed by heading title. Every heading node has a `content` list
// (one entry per occurrence: its lines, tags, meeting id and file path); the root also carries the
// id of the last meeting added. Keys in RESERVED are data, not child headings.

import type { ResultEntry, TopicNode } from "./types";

const RESERVED: string[] = ["tags", "content", "id"];

// Topic grouping lists (see the plugin settings). Empty by default: each user adds their own
// groups (e.g. teams, places, projects) in Settings → Meeting Composer.
export const DEFAULT_PRIORITY_BEFORE_CITIES: string[] = [];
export const DEFAULT_PRIORITY_AFTER_CITIES: string[] = [];
export const DEFAULT_CITIES: string[] = [];

/** One occurrence of a heading in one meeting. */
export interface ContentEntry {
	lines: string[];
	id: string;
	tags: string[];
	path: string;
}

/** A heading node of the topic dictionary (children are the other keys). */
export interface TopicDict {
	content?: ContentEntry[];
	id?: string;
	tags?: string[];
	[child: string]: unknown;
}

/** A match before it is flattened into ResultEntry rows. */
interface TopicHit {
	topic: TopicDict;
	parent: string[];
	name: string;
	tags: string[] | undefined;
}

interface Heading {
	level: number;
	title: string;
	content: string[];
	tags: string[];
	children: Heading[];
	parent?: Heading | null;
	id: string;
}

type Toggle = () => unknown;

function isObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null;
}

function hasOwn(o: object, key: string): boolean {
	return Object.getOwnPropertyDescriptor(o, key) !== undefined;
}

function asDict(v: unknown): TopicDict {
	return isObject(v) ? v : {};
}

function uniqueTags(entries: ContentEntry[] | undefined): string[] {
	const tags: string[] = [];
	for (const entry of entries ?? []) {
		for (const tag of entry.tags) if (!tags.includes(tag)) tags.push(tag);
	}
	return tags;
}

export class MarkdownParser {
	Tree: TopicDict;
	priorityBeforeCities: string[];
	priorityAfterCities: string[];
	cities: string[];

	constructor() {
		this.Tree = {};
		this.priorityBeforeCities = [...DEFAULT_PRIORITY_BEFORE_CITIES];
		this.priorityAfterCities = [...DEFAULT_PRIORITY_AFTER_CITIES];
		this.cities = [...DEFAULT_CITIES];
	}

	setPriorityLists(before: string[], cities: string[], after: string[]): void {
		this.priorityBeforeCities = before;
		this.cities = cities;
		this.priorityAfterCities = after;
	}

	private topicPriority(name: string): number {
		const lower = name.toLowerCase();
		const before = this.priorityBeforeCities.findIndex(t => t.toLowerCase() === lower);
		if (before !== -1) return before;
		if (this.cities.some(c => lower.includes(c.toLowerCase()))) return this.priorityBeforeCities.length;
		const after = this.priorityAfterCities.findIndex(t => t.toLowerCase() === lower);
		if (after !== -1) return this.priorityBeforeCities.length + 1 + after;
		return Infinity;
	}

	resetTree(): void {
		this.Tree = {};
	}

	getTree(): TopicDict {
		return this.Tree;
	}

	parseMarkdown(markdownText: string, id = ""): Heading[] {
		const lines = markdownText.split("\n");
		const headings: Heading[] = [];
		const parentStack: Heading[] = [];

		for (const line of lines) {
			const matchHeading = line.match(/^#{1,6} (.+)/);
			const matchTags = line.match(/(?:#(\w+)|\[([^\]]+)\])/g);

			if (matchHeading) {
				const level = matchHeading[0].indexOf(" ") + 1;
				let titleWithTags = matchHeading[1].trim();
				const tags: string[] = [];

				if (matchTags) {
					for (const tagMatch of matchTags) {
						tags.push(tagMatch.replace(/^#|\[|\]/g, ""));
						titleWithTags = titleWithTags.replace(tagMatch, "").trim();
					}
				}

				const heading: Heading = { level, title: titleWithTags, content: [], tags, children: [], id };

				while (parentStack.length > 0 && level <= parentStack[parentStack.length - 1].level) {
					parentStack.pop();
				}

				if (parentStack.length > 0) parentStack[parentStack.length - 1].children.push(heading);
				else headings.push(heading);

				heading.parent = parentStack[parentStack.length - 1] || null;
				parentStack.push(heading);
			} else if (parentStack.length > 0) {
				parentStack[parentStack.length - 1].content.push(line);
			}
		}

		return headings;
	}

	getParentHeaders(head: Heading, list: string[] = []): string[] {
		if (head.parent && head.parent.title) {
			this.getParentHeaders(head.parent, list);
			list.push(head.parent.title);
		}
		return list;
	}

	insertInDictionary(dict: TopicDict, node: Heading, filePath = ""): void {
		let current = dict;
		for (const parent of this.getParentHeaders(node, [])) {
			if (!(parent in current)) current[parent] = { content: [] };
			current = current[parent] as TopicDict;
		}
		if (!(node.title in current)) current[node.title] = { content: [] };
		current = current[node.title] as TopicDict;
		(current.content ??= []).push({ lines: node.content, id: node.id, tags: node.tags, path: filePath });
	}

	insertTreeInDictionary(dict: TopicDict, tree: Heading, filePath = ""): void {
		for (const child of tree.children) this.insertTreeInDictionary(dict, child, filePath);
		this.insertInDictionary(dict, tree, filePath);
	}

	extractDictionaryFromMDFile(markdownText: string, historic: TopicDict = {}, id = "", filePath = ""): TopicDict {
		const dict = historic;
		for (const head of this.parseMarkdown(markdownText, id)) this.insertTreeInDictionary(dict, head, filePath);
		dict.id = id;
		return dict;
	}

	AppendToExistingTree(markdownText: string, id = "", filePath = ""): void {
		this.Tree = this.extractDictionaryFromMDFile(markdownText, this.Tree, id, filePath);
	}

	GenerateTopicTree(preset = true, toggle: Toggle = () => null): { name: string; children: TopicNode[]; isOpen: boolean; toggleFolder: Toggle; path: string[] } {
		return {
			name: "Topic Tree",
			children: this.GenerateTopicTreeFrom(this.Tree, preset, toggle, []),
			isOpen: preset,
			toggleFolder: toggle,
			path: [],
		};
	}

	GenerateTopicTreeFrom(tree: TopicDict, preset = true, toggle: Toggle = () => null, parentPath: string[] = []): TopicNode[] {
		const hasChildren = (key: string) => Object.keys(asDict(tree[key])).some(k => !RESERVED.includes(k));

		const filtered = Object.keys(tree)
			.filter(value => !RESERVED.includes(value))
			.sort((a, b) => {
				const aHasChildren = hasChildren(a);
				const bHasChildren = hasChildren(b);
				if (aHasChildren !== bHasChildren) return aHasChildren ? -1 : 1;
				const pa = this.topicPriority(a);
				const pb = this.topicPriority(b);
				if (pa !== pb) return pa - pb;
				return a.localeCompare(b);
			});

		return filtered.map(element => ({
			name: element,
			children: this.GenerateTopicTreeFrom(asDict(tree[element]), preset, toggle, [...parentPath, element]),
			isOpen: preset,
			toggleFolder: toggle,
			path: parentPath,
		}));
	}

	getTagsFromHeading(head: TopicDict): string[] {
		return uniqueTags(head.content);
	}

	/** Collects every heading named `topic` (with its ancestor path) into `answer`. */
	getTopicToList(topic: string, dict: unknown, historic: string[] = [], answer: TopicHit[] = []): TopicDict | true | null {
		let done: true | null = null;
		if (!isObject(dict)) return done;
		for (const key in dict) {
			historic.push(key);
			const val = this.getTopicToList(topic, dict[key], historic, answer);
			if (val !== null && key !== "content" && val !== true) {
				answer.push({ topic: val, parent: [...historic], name: topic, tags: val.tags });
				done = true;
			}
			historic.pop();
		}
		if (hasOwn(dict, topic)) {
			const found = asDict(dict[topic]);
			if (historic.length === 0) answer.push({ topic: found, parent: [], name: topic, tags: this.getTagsFromHeading(found) });
			return found;
		}
		return done;
	}

	/** Collects the content entries tagged `tag` (with their heading path) into `answer`. */
	getTagToList(tag: string, dict: unknown, historic: string[] = [], answer: TopicHit[] = []): TopicDict | true | null {
		let done: true | null = null;
		if (!isObject(dict)) return done;
		for (const key in dict) {
			historic.push(key);
			const val = this.getTagToList(tag, dict[key], historic, answer);
			if (val !== null && key !== "content" && val !== true) {
				answer.push({ topic: val, parent: [...historic], name: tag, tags: val.tags });
				done = true;
			}
			historic.pop();
		}
		if ("content" in dict && Array.isArray(dict.content)) {
			const found: TopicDict = { content: (dict.content as ContentEntry[]).filter(x => x.tags.includes(tag)) };
			const tags = uniqueTags(found.content);
			if (found.content && found.content.length > 0) {
				if (historic.length === 0) answer.push({ topic: found, parent: [], name: tag, tags });
				found.tags = tags;
				return found;
			}
		}
		return done;
	}

	getTopics(topic: string, tree: TopicDict, full = false): TopicHit[] {
		const out: TopicHit[] = [];
		this.getTopicToList(topic, tree, [], out);

		if (out.length === 1 && full) {
			let subTree: TopicDict = tree;
			for (const element of out[0].parent) subTree = asDict(tree[element]);
			subTree = asDict(subTree[topic]);

			const childParent = [...out[0].parent, topic];
			for (const child of Object.keys(subTree)) {
				if (!RESERVED.includes(child)) {
					const node = asDict(subTree[child]);
					out.push({ topic: node, parent: childParent, name: child, tags: this.getTagsFromHeading(node) });
				}
			}
		}
		return [...out];
	}

	getAllTopicNames(dict: unknown = this.Tree, names: string[] = []): string[] {
		if (!isObject(dict)) return names;
		for (const key of Object.keys(dict)) {
			if (!RESERVED.includes(key)) {
				if (!names.includes(key)) names.push(key);
				this.getAllTopicNames(dict[key], names);
			}
		}
		return names.sort((a, b) => a.localeCompare(b));
	}

	getOrganizedTopicsFromTree(topics: string, tree: TopicDict, full = false): ResultEntry[] {
		return this.organizeInChronologicOrder(this.getTopics(topics, tree, full));
	}

	getOrganizedTopics(topics: string, full = false): ResultEntry[] {
		return this.organizeInChronologicOrder(this.getTopics(topics, this.Tree, full));
	}

	getTags(tag: string, tree: TopicDict): TopicHit[] {
		const out: TopicHit[] = [];
		this.getTagToList(tag, tree, [], out);
		return [...out];
	}

	getOrganizedTagsFromTree(tags: string, tree: TopicDict): ResultEntry[] {
		return this.organizeInChronologicOrder(this.getTags(tags, tree));
	}

	getOrganizedTags(tags: string): ResultEntry[] {
		return this.organizeInChronologicOrder(this.getTags(tags, this.Tree));
	}

	organizeInChronologicOrder(hits: TopicHit[]): ResultEntry[] {
		let out: ResultEntry[] = [];
		for (const hit of hits) {
			for (const element of hit.topic.content ?? []) {
				out.push({ content: element.lines, parent: hit.parent, tags: element.tags, id: element.id, path: element.path, name: hit.name });
			}
		}
		out = out.sort((a, b) => a.parent.length - b.parent.length);
		out = out.sort((a, b) => Date.parse(b.id) - Date.parse(a.id));
		return out;
	}

	convertOrganizedTopicToMD(entries: ResultEntry[]): string {
		let str = "";
		for (const entry of entries) {
			str = `${str}# `;
			for (const parent of entry.parent) str = `${str}${parent}/`;
			str = `${str}${entry.name}\n`;
			const anchor = [...entry.parent, entry.name].join("#");
			str = `${str}## [[${entry.path || entry.id}#${anchor}|${entry.id}]]\n`;
			for (const tag of entry.tags) str = `${str}#${tag} `;
			str += "\n";
			for (const line of entry.content) str = `${str}${line}\n`;
		}
		return str;
	}
}
