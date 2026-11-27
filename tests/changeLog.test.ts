import { describe, expect, it } from "vitest";
import {
	canRevert,
	hashText,
	makeEntry,
	makeFileChange,
	parseLog,
	revertChange,
	rotateLog,
	serializeEntry,
} from "../src/core/changeLog";

describe("makeFileChange", () => {
	it("stores the minimal replacement and both hashes", () => {
		const c = makeFileChange("a.md", "Hello world", "Hello brave world")!;
		expect(c).toMatchObject({ path: "a.md", start: 6, end: 6, removed: "", inserted: "brave " });
		expect(c.beforeHash).toBe(hashText("Hello world"));
		expect(c.afterHash).toBe(hashText("Hello brave world"));
		expect(makeFileChange("a.md", "same", "same")).toBeNull();
	});

	it("is reversible when the file still matches", () => {
		const before = "# A\nTask #open-card ^card-1\n";
		const after = "# A\nTask #closed-card ^card-1\n";
		const c = makeFileChange("a.md", before, after)!;
		expect(canRevert(c, after)).toBe(true);
		expect(revertChange(c, after)).toBe(before);
		expect(canRevert(c, after + "edited")).toBe(false);
	});

	it("hashes differ for different texts and are stable", () => {
		expect(hashText("abc")).toBe(hashText("abc"));
		expect(hashText("abc")).not.toBe(hashText("abd"));
		expect(hashText("")).toMatch(/^[0-9a-f]{14}$/);
	});
});

describe("makeEntry", () => {
	const meta = { actor: "settings" as const, action: "rename-heading", summary: 'Rename heading "A" → "B"' };

	it("builds one entry for many files and counts distinct files", () => {
		const e = makeEntry(meta, [
			{ path: "a.md", before: "# A", after: "# B" },
			{ path: "b.md", before: "# A\n", after: "# B\n" },
			{ path: "c.md", before: "x", after: "x" },
		], { now: new Date("2026-11-26T10:00:00Z"), id: "e1", details: ["topic list"] })!;
		expect(e).toMatchObject({ id: "e1", time: "2026-11-26T10:00:00.000Z", filesAffected: 2, details: ["topic list"] });
		expect(e.changes.map(c => c.path)).toEqual(["a.md", "b.md"]);
	});

	it("returns null when nothing changed", () => {
		expect(makeEntry(meta, [{ path: "a", before: "x", after: "x" }])).toBeNull();
	});
});

describe("JSONL + rotation", () => {
	const entry = (i: number) =>
		makeEntry({ actor: "user", action: "edit", summary: "e" + i }, [{ path: "a.md", before: "x", after: "y" + i }], { id: "e" + i })!;

	it("round-trips and skips torn lines", () => {
		const text = serializeEntry(entry(1)) + serializeEntry(entry(2)) + '{"id":"broken';
		const parsed = parseLog(text);
		expect(parsed.map(e => e.id)).toEqual(["e1", "e2"]);
		expect(parsed[1].changes[0].inserted).toBe("y2");
	});

	it("rotates by entry count, keeping the newest", () => {
		const text = [1, 2, 3, 4, 5].map(i => serializeEntry(entry(i))).join("");
		expect(rotateLog(text, { maxEntries: 10, maxBytes: 1e9 })).toBeNull();
		const r = rotateLog(text, { maxEntries: 2, maxBytes: 1e9 })!;
		expect(parseLog(r).map(e => e.id)).toEqual(["e4", "e5"]);
	});

	it("rotates by size but always keeps the newest entry", () => {
		const text = [1, 2, 3].map(i => serializeEntry(entry(i))).join("");
		const one = serializeEntry(entry(3)).length;
		expect(parseLog(rotateLog(text, { maxEntries: 100, maxBytes: one + 1 })!).map(e => e.id)).toEqual(["e3"]);
		expect(parseLog(rotateLog(text, { maxEntries: 100, maxBytes: 5 })!).map(e => e.id)).toEqual(["e3"]);
	});
});
