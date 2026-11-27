import { describe, expect, it } from "vitest";
import { conflictCopyPath, fileDocName, inSyncScope, isConflictCopy, isSafeRelativePath, parseDocName, parseFolderList, parseSharedTopicLists, treeDocName } from "../src/collab/protocol";
import { rebase3, userColor } from "../src/collab/textMerge";
import { collabUrl, normalizeServerUrl } from "../src/collab/api";
import { lineOf, lineStart } from "../src/collab/SyncEngine";

describe("doc names", () => {
	it("round-trips file and tree names", () => {
		expect(parseDocName(fileDocName("w_abc", "Atas/2026-11-26 Meeting.md"))).toEqual({ kind: "file", workspaceId: "w_abc", path: "Atas/2026-11-26 Meeting.md" });
		expect(parseDocName(treeDocName("w_abc"))).toEqual({ kind: "tree", workspaceId: "w_abc" });
	});

	it("rejects unsafe names", () => {
		for (const bad of ["ws:w/../x.md", "ws:w//x.md", "ws:w/", "x:w/a.md", "ws:/a.md", "ws:w/a\\b.md", "ws:w/./a.md", "ws:w w/a.md"]) {
			expect(parseDocName(bad)).toBeNull();
		}
		expect(isSafeRelativePath("Atas/a.md")).toBe(true);
		expect(isSafeRelativePath("/etc/passwd")).toBe(false);
	});
});

describe("sync scope", () => {
	it("syncs minutes markdown and every .orgboard", () => {
		expect(inSyncScope("Atas/2026-11-26.md", "Atas")).toBe(true);
		expect(inSyncScope("Atas/sub/x.md", "Atas/")).toBe(true);
		expect(inSyncScope("Notes/x.md", "Atas")).toBe(false);
		expect(inSyncScope("Boards/Sectors.orgboard", "Atas")).toBe(true);
		expect(inSyncScope("Atas/image.png", "Atas")).toBe(false);
		expect(inSyncScope(".obsidian/plugins/x.md", "")).toBe(false);
		expect(inSyncScope(".trash/Atas/x.md", "")).toBe(false);
		expect(inSyncScope("x.md", "")).toBe(true);
	});

	it("syncs several folders", () => {
		const dirs = parseFolderList("Atas\n /Projects/ , Team/Notes\n\nAtas");
		expect(dirs).toEqual(["Atas", "Projects", "Team/Notes"]);
		expect(inSyncScope("Atas/x.md", dirs)).toBe(true);
		expect(inSyncScope("Projects/a/b.md", dirs)).toBe(true);
		expect(inSyncScope("Team/Notes/y.md", dirs)).toBe(true);
		expect(inSyncScope("Team/Other/y.md", dirs)).toBe(false);
		expect(inSyncScope("AtasOld/x.md", dirs)).toBe(false);
		expect(inSyncScope("x.md", dirs)).toBe(false);
		expect(inSyncScope("Boards/S.orgboard", dirs)).toBe(true);
		expect(parseFolderList("/")).toEqual([""]);
		expect(inSyncScope("x.md", parseFolderList("/"))).toBe(true);
		expect(inSyncScope("x.md", [])).toBe(false);
	});

	it("keeps the vault config folder out even when it was renamed", () => {
		expect(inSyncScope("config/plugins/x.md", "", "config")).toBe(false);
		expect(inSyncScope("configs/x.md", "", "config")).toBe(true);
	});

	it("never syncs conflict copies", () => {
		const copy = conflictCopyPath("Atas/2026-11-26 Meeting.md", new Date(2026, 10, 26, 9, 5));
		expect(copy).toBe("Atas/2026-11-26 Meeting (conflict 2026-11-26 09-05).md");
		expect(isConflictCopy(copy)).toBe(true);
		expect(inSyncScope(copy, "Atas")).toBe(false);
		expect(isConflictCopy("Atas/2026-11-26 Meeting.md")).toBe(false);
	});

	it("numbers conflict copies that already exist", () => {
		const taken = new Set(["a (conflict 2026-01-02 03-04).md"]);
		const copy = conflictCopyPath("a.md", new Date(2026, 0, 2, 3, 4), p => taken.has(p));
		expect(copy).toBe("a (conflict 2026-01-02 03-04 2).md");
		expect(isConflictCopy(copy)).toBe(true);
		expect(conflictCopyPath("Boards/B.orgboard", new Date(2026, 0, 2, 3, 4))).toBe("Boards/B (conflict 2026-01-02 03-04).orgboard");
	});
});

describe("rebase3", () => {
	const base = "# A\nline one\nline two\nline three\n";
	it("merges edits in different places", () => {
		const local = base.replace("one", "ONE");
		const remote = base.replace("three", "3");
		expect(rebase3(base, local, remote)).toBe("# A\nline ONE\nline two\nline 3\n");
		expect(rebase3(base, remote, local)).toBe("# A\nline ONE\nline two\nline 3\n");
	});

	it("takes the only side that changed, or identical edits once", () => {
		expect(rebase3(base, base, base + "x")).toBe(base + "x");
		expect(rebase3(base, base + "x", base)).toBe(base + "x");
		expect(rebase3(base, base + "x", base + "x")).toBe(base + "x");
	});

	it("reports overlapping edits as a conflict", () => {
		expect(rebase3(base, base.replace("two", "2"), base.replace("two", "TWO"))).toBeNull();
	});

	it("keeps both insertions at the same point (local first)", () => {
		expect(rebase3("ab", "aXb", "aYb")).toBe("aXYb");
	});
});

describe("helpers", () => {
	it("builds the collab URL", () => {
		expect(collabUrl("http://192.168.1.10:8787/")).toBe("ws://192.168.1.10:8787/collab");
		expect(collabUrl("https://mc.example.com")).toBe("wss://mc.example.com/collab");
		expect(normalizeServerUrl("192.168.1.10:8787/")).toBe("http://192.168.1.10:8787");
	});

	it("maps offsets and lines", () => {
		const t = "a\nbb\nccc";
		expect(lineOf(t, 0)).toBe(0);
		expect(lineOf(t, 3)).toBe(1);
		expect(lineOf(t, 5)).toBe(2);
		expect(lineStart(t, 2)).toBe(5);
		expect(lineStart(t, 9)).toBe(-1);
	});

	it("gives stable user colours", () => {
		expect(userColor("Ana")).toEqual(userColor("Ana"));
		expect(userColor("Ana").colorLight).toMatch(/^#[0-9a-f]{6}33$/);
	});
});

describe("shared topic ordering", () => {
	it("accepts a valid value and rejects anything else", () => {
		const v = { priorityBeforeCities: ["Board"], cities: ["Lisboa"], priorityAfterCities: [], updatedAt: 5, by: "Ana" };
		expect(parseSharedTopicLists(v)).toEqual(v);
		expect(parseSharedTopicLists({ ...v, updatedAt: undefined, by: 3 })).toEqual({ ...v, updatedAt: 0, by: "" });
		expect(parseSharedTopicLists(null)).toBeNull();
		expect(parseSharedTopicLists("x")).toBeNull();
		expect(parseSharedTopicLists({ ...v, cities: [1] })).toBeNull();
		expect(parseSharedTopicLists({ cities: [] })).toBeNull();
	});
});
