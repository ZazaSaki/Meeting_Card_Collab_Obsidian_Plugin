import { describe, expect, it } from "vitest";
import { describePreview } from "../../src/sync/HeaderOps";
import { FinishedOperation } from "../../src/sync/MarkdownMutator";
import { makeHarness } from "./harness";

const UA = [
	{ level: 1, text: "Aveiro" },
	{ level: 2, text: "University of Aveiro" },
];

describe("HeaderOps on the fixture vault", () => {
	it("previews, then renames one path everywhere as one operation", async () => {
		const h = await makeHarness();
		const ops: FinishedOperation[] = [];
		h.mutator.setOperationSink(op => void ops.push(op));

		const entry = h.headerOps.entries().find(e => e.slug === "aveiro/university-of-aveiro")!;
		expect(entry.occurrences).toBe(4); // 10-28, 11-04, 11-11, 11-25 (the fenced copy in 11-25 does not count)
		const preview = await h.headerOps.preview(UA, "Universidade de Aveiro");
		expect(describePreview(preview)).toBe(
			"Will change 4 headings in 4 files; 2 links; 1 board column; topic list 'Organizations'.",
		);

		const r = await h.headerOps.renameEverywhere(UA, "Universidade de Aveiro");
		expect(r).toMatchObject({ headings: 4, links: 2, boards: 1, lists: ["priorityBeforeCities"] });
		expect(h.read("Atas/2026-11-04 Reunião.md")).toContain("# Aveiro\n## Universidade de Aveiro\n### Prof. Silva");
		// same text under another parent and inside a code fence: untouched
		expect(h.read("Atas/2026-11-04 Reunião.md")).toContain("# Porto\n## University of Aveiro");
		expect(h.read("Atas/2026-11-25 Reunião.md")).toContain("```markdown\n# Aveiro\n## University of Aveiro\n");
		expect(h.read("Atas/2026-11-11 Reunião.md")).toContain("[[2026-11-04 Reunião#Universidade de Aveiro]]");
		expect(h.read("Atas/2026-11-18 Reunião.md")).toContain("[[2026-11-04 Reunião#Aveiro#Universidade de Aveiro|UA notes]]");
		expect(h.read("Boards/Organizações.orgboard")).toContain('"ruleValue": "aveiro/universidade-de-aveiro"');
		expect(h.lists.priorityBeforeCities).toEqual(["Universidade de Aveiro", "Câmara Municipal"]);

		expect(ops.length).toBe(1);
		expect(ops[0].meta).toMatchObject({ actor: "settings", action: "rename-heading" });
		expect(ops[0].writes.map(w => w.path).sort()).toEqual([
			"Atas/2026-10-28 Reunião.md",
			"Atas/2026-11-04 Reunião.md",
			"Atas/2026-11-11 Reunião.md",
			"Atas/2026-11-18 Reunião.md",
			"Atas/2026-11-25 Reunião.md",
			"Boards/Organizações.orgboard",
		]);

		// idempotent: nothing left to rename
		const again = await h.headerOps.preview(UA, "Universidade de Aveiro");
		expect(again.plan.headings + again.plan.links + again.boards.length).toBe(0);
		expect(h.store.getCard("card-k3x9f2")!.hierarchy.slug).toBe("aveiro/universidade-de-aveiro/prof-silva");
	});
});
