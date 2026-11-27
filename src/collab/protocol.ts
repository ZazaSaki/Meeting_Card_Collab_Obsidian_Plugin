// Wire protocol shared by the plugin client (src/collab) and the sync server (server/).
// Pure: no Obsidian, no Yjs imports — the server imports this file directly.

/** Name of the Y.Text that holds a file's content inside its Y.Doc. */
export const TEXT_FIELD = "content";
/** Name of the Y.Map (in the tree doc) that lists the workspace's files. */
export const TREE_FIELD = "files";
/** Y.Map in the workspace tree doc: workspace-wide plugin settings shared by every member. */
export const SETTINGS_FIELD = "settings";
/** SETTINGS_FIELD key holding the topic ordering lists (see SharedTopicLists). */
export const TOPIC_LISTS_KEY = "topicLists";

/** The topic ordering of a workspace (Settings → Topic ordering), last writer wins. */
export interface SharedTopicLists {
	priorityBeforeCities: string[];
	cities: string[];
	priorityAfterCities: string[];
	updatedAt: number;
	by: string;
}

/** Validates a SharedTopicLists value read from the shared map (anything else → null). */
export function parseSharedTopicLists(v: unknown): SharedTopicLists | null {
	if (!v || typeof v !== "object") return null;
	const o = v as Record<string, unknown>;
	const list = (x: unknown): string[] | null => (Array.isArray(x) && x.every((s): s is string => typeof s === "string") ? x : null);
	const a = list(o.priorityBeforeCities), b = list(o.cities), c = list(o.priorityAfterCities);
	if (!a || !b || !c) return null;
	return { priorityBeforeCities: a, cities: b, priorityAfterCities: c, updatedAt: typeof o.updatedAt === "number" ? o.updatedAt : 0, by: typeof o.by === "string" ? o.by : "" };
}

/** One entry of the workspace file tree (Y.Map value, plain JSON). */
export interface TreeEntry {
	/** true once the file was deleted (or renamed away); the doc is kept so it can be restored */
	deleted?: boolean;
	/** set together with deleted when the file was renamed */
	renamedTo?: string;
	/** ms epoch of the last tree change for this path */
	updatedAt: number;
	/** display name of the user that made the last tree change */
	by?: string;
}

const FILE_PREFIX = "ws:";
const TREE_SUFFIX = "::tree";

export function fileDocName(workspaceId: string, path: string): string {
	return `${FILE_PREFIX}${workspaceId}/${path}`;
}

export function treeDocName(workspaceId: string): string {
	return `${FILE_PREFIX}${workspaceId}${TREE_SUFFIX}`;
}

export type ParsedDocName =
	| { kind: "tree"; workspaceId: string }
	| { kind: "file"; workspaceId: string; path: string };

const WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Rejects absolute paths, "..", empty segments, backslashes and control characters. */
export function isSafeRelativePath(path: string): boolean {
	if (!path || path.length > 1024) return false;
	if (path.startsWith("/") || path.includes("\\")) return false;
	// eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects
	if (/[\u0000-\u001f]/.test(path)) return false;
	return path.split("/").every(seg => seg !== "" && seg !== "." && seg !== "..");
}

export function parseDocName(name: string): ParsedDocName | null {
	if (!name.startsWith(FILE_PREFIX)) return null;
	const rest = name.slice(FILE_PREFIX.length);
	if (rest.endsWith(TREE_SUFFIX)) {
		const workspaceId = rest.slice(0, -TREE_SUFFIX.length);
		return WORKSPACE_ID_RE.test(workspaceId) ? { kind: "tree", workspaceId } : null;
	}
	const slash = rest.indexOf("/");
	if (slash <= 0) return null;
	const workspaceId = rest.slice(0, slash);
	const path = rest.slice(slash + 1);
	if (!WORKSPACE_ID_RE.test(workspaceId) || !isSafeRelativePath(path)) return null;
	return { kind: "file", workspaceId, path };
}

/** "Atas, Projects\n/Team/ " -> ["Atas", "Projects", "Team"]; "/" (or an empty entry next to a slash) means the whole vault -> "". */
export function parseFolderList(text: string | string[]): string[] {
	const parts = Array.isArray(text) ? text : text.split(/[\n,]/);
	const out: string[] = [];
	for (const raw of parts) {
		const t = raw.trim();
		if (!t) continue;
		const dir = t.replace(/^\/+|\/+$/g, "");
		if (!out.includes(dir)) out.push(dir);
	}
	return out;
}

/**
 * Files that are synced: markdown under any of `folders` and every .orgboard file.
 * A folder "" means the whole vault; an empty list syncs no markdown (callers substitute a default first).
 */
export function inSyncScope(path: string, folders: string | string[], configDir = ""): boolean {
	if (!isSafeRelativePath(path)) return false;
	// dot-folders (the vault config folder, .trash, …) and the config folder when it was renamed
	if (path.split("/").some(s => s.startsWith("."))) return false;
	if (configDir && (path === configDir || path.startsWith(configDir + "/"))) return false;
	if (isConflictCopy(path)) return false;
	if (path.endsWith(".orgboard")) return true;
	if (!path.endsWith(".md")) return false;
	const dirs = typeof folders === "string" ? [folders.trim().replace(/^\/+|\/+$/g, "")] : folders;
	return dirs.some(dir => dir === "" || path.startsWith(dir + "/"));
}

const CONFLICT_RE = / \(conflict \d{4}-\d{2}-\d{2} \d{2}-\d{2}(?: \d+)?\)\.[^./]+$/;

/** "Atas/x.md" -> "Atas/x (conflict 2026-11-26 14-05).md" */
export function conflictCopyPath(path: string, when: Date, taken: (p: string) => boolean = () => false): string {
	const p2 = (n: number) => String(n).padStart(2, "0");
	const stamp = `${when.getFullYear()}-${p2(when.getMonth() + 1)}-${p2(when.getDate())} ${p2(when.getHours())}-${p2(when.getMinutes())}`;
	const slash = path.lastIndexOf("/");
	const dot = path.lastIndexOf(".");
	const hasExt = dot > slash + 1;
	const base = hasExt ? path.slice(0, dot) : path;
	const ext = hasExt ? path.slice(dot) : ".md";
	let candidate = `${base} (conflict ${stamp})${ext}`;
	for (let i = 2; taken(candidate); i++) candidate = `${base} (conflict ${stamp} ${i})${ext}`;
	return candidate;
}

/** Conflict copies stay local: they are not synced and not indexed as minutes (their card ids are duplicates). */
export function isConflictCopy(path: string): boolean {
	return CONFLICT_RE.test(path);
}

export type Role = "owner" | "editor" | "viewer";

export function canWrite(role: Role | null | undefined): boolean {
	return role === "owner" || role === "editor";
}
