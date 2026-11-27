import { describe, expect, it } from "vitest";
import {
	listHeadingPaths,
	planHeadingRename,
	renameHeading,
	renameHeadingLinks,
	renameInBoard,
	renameInList,
	rewriteHeadingLine,
} from "../src/core/headingRename";
import { OrgBoardFileSchema } from "../src/types";

const DOC = `# Aveiro
## University of Aveiro
### Prof. Silva
Confirm budget #open-card #calling ^card-a1

## City Council
Prose.

# Porto
## University of Aveiro
Other text.`;

const UA = [
	{ level: 1, text: "Aveiro" },
	{ level: 2, text: "University of Aveiro" },
];

describe("listHeadingPaths", () => {
	it("aggregates by full path slug with occurrences and files", () => {
		const entries = listHeadingPaths([
			{ path: "a.md", text: DOC },
			{ path: "b.md", text: "# Aveiro\n## University of Aveiro\n\n# Aveiro\n## University of Aveiro" },
		]);
		const ua = entries.find(e => e.slug === "aveiro/university-of-aveiro")!;
		expect(ua.occurrences).toBe(3);
		expect(ua.files).toEqual(["a.md", "b.md"]);
		expect(ua.level).toBe(2);
		expect(ua.text).toBe("University of Aveiro");
		expect(entries.find(e => e.slug === "porto/university-of-aveiro")!.occurrences).toBe(1);
		expect(entries.map(e => e.slug)).toContain("aveiro/university-of-aveiro/prof-silva");
	});
});

describe("renameHeading", () => {
	it("renames only the matching path, not the same text under another parent", () => {
		const r = renameHeading(DOC, UA, "Universidade de Aveiro");
		expect(r.count).toBe(1);
		expect(r.text).toContain("# Aveiro\n## Universidade de Aveiro\n### Prof. Silva");
		expect(r.text).toContain("# Porto\n## University of Aveiro");
	});

	it("renames every level", () => {
		expect(renameHeading(DOC, [{ level: 1, text: "Aveiro" }], "Aveiro (cidade)").text.split("\n")[0]).toBe("# Aveiro (cidade)");
		const h3 = renameHeading(DOC, [...UA, { level: 3, text: "Prof. Silva" }], "Prof.ª Silva");
		expect(h3.count).toBe(1);
		expect(h3.text).toContain("### Prof.ª Silva\nConfirm budget");
	});

	it("children of a renamed heading keep matching (the stack uses the original text)", () => {
		const doc = "# A\n## B\n# A\n## B";
		const r = renameHeading(doc, [{ level: 1, text: "A" }], "Z");
		expect(r.text).toBe("# Z\n## B\n# Z\n## B");
		expect(r.count).toBe(2);
	});

	it("matches by slug: accents and case", () => {
		const doc = "# Coimbra\n## Câmara Municipal\nx\n# coimbra\n## camara municipal";
		const r = renameHeading(doc, [{ level: 1, text: "Coimbra" }, { level: 2, text: "Camara Municipal" }], "Câmara Municipal de Coimbra");
		expect(r.count).toBe(2);
		expect(r.text).toBe("# Coimbra\n## Câmara Municipal de Coimbra\nx\n# coimbra\n## Câmara Municipal de Coimbra");
	});

	it("leaves headings inside code fences and front-matter alone", () => {
		const doc = "---\ntitle: x\n---\n# Aveiro\n```\n# Aveiro\n```\n~~~md\n# Aveiro\n~~~";
		const r = renameHeading(doc, [{ level: 1, text: "Aveiro" }], "Aveiro (cidade)");
		expect(r.count).toBe(1);
		expect(r.text).toBe("---\ntitle: x\n---\n# Aveiro (cidade)\n```\n# Aveiro\n```\n~~~md\n# Aveiro\n~~~");
	});

	it("keeps CRLF line endings", () => {
		const r = renameHeading("# Aveiro\r\n## University of Aveiro\r\ntext\r\n", UA, "UA");
		expect(r.text).toBe("# Aveiro\r\n## UA\r\ntext\r\n");
	});

	it("keeps tags and closing hashes on the heading line", () => {
		expect(rewriteHeadingLine("## University of Aveiro #uni #pt ##", "UA")).toBe("## UA #uni #pt ##");
		const r = renameHeading("# Aveiro\n## University of Aveiro #uni ##", UA, "UA");
		expect(r.text).toBe("# Aveiro\n## UA #uni ##");
	});

	it("does not treat H4+ as path segments", () => {
		const doc = "# Aveiro\n#### University of Aveiro\n## University of Aveiro";
		const r = renameHeading(doc, UA, "UA");
		expect(r.text).toBe("# Aveiro\n#### University of Aveiro\n## UA");
	});

	it("is idempotent", () => {
		const once = renameHeading(DOC, UA, "Universidade de Aveiro");
		const twice = renameHeading(once.text, UA, "Universidade de Aveiro");
		expect(twice.count).toBe(0);
		expect(twice.text).toBe(once.text);
		// same-slug rename (only case changes) reports nothing on the second run
		const c1 = renameHeading(DOC, UA, "university of aveiro");
		expect(c1.count).toBe(1);
		expect(renameHeading(c1.text, UA, "university of aveiro").count).toBe(0);
	});

	it("an empty target or empty name changes nothing", () => {
		expect(renameHeading(DOC, [], "X").count).toBe(0);
		expect(renameHeading(DOC, UA, "   ").text).toBe(DOC);
	});
});

describe("renameHeadingLinks", () => {
	it("rewrites [[file#Old]], [[file#Parent#Old]] and [[#Old]] with aliases", () => {
		const text = "See [[2026-11-04 Reunião#University of Aveiro]] and [[x#Aveiro#University of Aveiro|UA]] and [[#University of Aveiro]].";
		const r = renameHeadingLinks(text, "University of Aveiro", "Universidade de Aveiro", { ancestors: ["aveiro"] });
		expect(r.count).toBe(3);
		expect(r.text).toBe(
			"See [[2026-11-04 Reunião#Universidade de Aveiro]] and [[x#Aveiro#Universidade de Aveiro|UA]] and [[#Universidade de Aveiro]].",
		);
	});

	it("never touches block (recall) links or other parents", () => {
		const text = "[[m#^card-a1|University of Aveiro]] %%recall:2026-11-11 10:00%% [[m#Porto#University of Aveiro]]";
		const r = renameHeadingLinks(text, "University of Aveiro", "UA", { ancestors: ["aveiro"] });
		expect(r.count).toBe(0);
		expect(r.text).toBe(text);
	});

	it("respects shouldRewrite and code fences", () => {
		const text = "[[a#Old]] [[b#Old]]\n```\n[[a#Old]]\n```";
		const r = renameHeadingLinks(text, "Old", "New", { shouldRewrite: p => p === "a" });
		expect(r.text).toBe("[[a#New]] [[b#Old]]\n```\n[[a#Old]]\n```");
	});

	it("is idempotent", () => {
		const once = renameHeadingLinks("[[a#Old]]", "Old", "New");
		expect(renameHeadingLinks(once.text, "Old", "New").count).toBe(0);
	});
});

describe("planHeadingRename", () => {
	it("counts headings and links per file and only rewrites links into files holding the heading", () => {
		const files = [
			{ path: "Atas/a.md", text: DOC },
			{ path: "Atas/b.md", text: "# Aveiro\n## University of Aveiro\nsee [[a#University of Aveiro]] and [[c#University of Aveiro]]" },
			{ path: "Atas/c.md", text: "# Aveiro\n## Other" },
		];
		const resolve = (link: string) => (link === "a" ? "Atas/a.md" : link === "c" ? "Atas/c.md" : null);
		const plan = planHeadingRename(files, UA, "Universidade de Aveiro", resolve);
		expect(plan.headings).toBe(2);
		expect(plan.links).toBe(1);
		expect(plan.files.map(f => f.path)).toEqual(["Atas/a.md", "Atas/b.md"]);
		expect(plan.merges).toBe(false);
		expect(plan.files[1].after).toContain("[[a#Universidade de Aveiro]] and [[c#University of Aveiro]]");
	});

	it("reports a merge when the new name already exists as a sibling", () => {
		const plan = planHeadingRename([{ path: "a.md", text: DOC }], UA, "City Council");
		expect(plan.merges).toBe(true);
		expect(plan.headings).toBe(1);
	});
});

describe("renameInBoard / renameInList", () => {
	const board: OrgBoardFileSchema = {
		version: 1,
		activePresetId: "v1",
		presets: [
			{
				id: "v1",
				name: "Orgs",
				layout: "kanban",
				dropMode: "header",
				scopeFilter: { hierarchyPrefix: "aveiro/university-of-aveiro" },
				columns: [
					{ id: "c1", title: "University of Aveiro", ruleType: "header", ruleValue: "aveiro/university-of-aveiro" },
					{ id: "c2", title: "Silva", ruleType: "header", ruleValue: "aveiro/university-of-aveiro/prof-silva" },
					{ id: "c3", title: "Porto", ruleType: "header", ruleValue: "porto/university-of-aveiro" },
					{ id: "c4", title: "Open", ruleType: "status", ruleValue: "open" },
				],
			},
			{
				id: "v2",
				name: "Rel",
				layout: "kanban",
				dropMode: "header",
				scopeFilter: { hierarchyPrefix: "aveiro", topic: "Aveiro" },
				columns: [{ id: "r1", title: "University of Aveiro", ruleType: "header", ruleValue: "## University of Aveiro" }],
			},
		],
	};

	it("rewrites header columns at or below the path and the scope prefix", () => {
		const r = renameInBoard(board, UA, "Universidade de Aveiro");
		const cols = r.board.presets[0].columns;
		expect(cols[0]).toMatchObject({ ruleValue: "aveiro/universidade-de-aveiro", title: "Universidade de Aveiro" });
		expect(cols[1]).toMatchObject({ ruleValue: "aveiro/universidade-de-aveiro/prof-silva", title: "Silva" });
		expect(cols[2].ruleValue).toBe("porto/university-of-aveiro");
		expect(r.board.presets[0].scopeFilter?.hierarchyPrefix).toBe("aveiro/universidade-de-aveiro");
		expect(r.board.presets[1].columns[0].ruleValue).toBe("## Universidade de Aveiro");
		expect(r.columns).toBe(3);
		expect(r.filters).toBe(1);
	});

	it("renames the topic filter for top-level renames and is a no-op otherwise", () => {
		const r = renameInBoard(board, [{ level: 1, text: "Aveiro" }], "Aveiro (cidade)");
		expect(r.board.presets[1].scopeFilter).toMatchObject({ hierarchyPrefix: "aveiro-cidade", topic: "Aveiro (cidade)" });
		// relative column follows the prefix automatically
		expect(r.board.presets[1].columns[0].ruleValue).toBe("## University of Aveiro");
		const none = renameInBoard(board, [{ level: 1, text: "Lisboa" }], "X");
		expect(none.board).toBe(board);
	});

	it("renames list entries case-insensitively and merges duplicates", () => {
		expect(renameInList(["Aveiro", "Coimbra"], "aveiro", "Aveiro (cidade)")).toEqual({ list: ["Aveiro (cidade)", "Coimbra"], changed: true });
		expect(renameInList(["Aveiro", "Coimbra"], "Aveiro", "Coimbra")).toEqual({ list: ["Coimbra"], changed: true });
		const l = ["A"];
		expect(renameInList(l, "B", "C")).toEqual({ list: l, changed: false });
	});
});
