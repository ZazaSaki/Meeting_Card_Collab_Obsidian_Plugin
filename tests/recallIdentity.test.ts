import { describe, expect, it } from "vitest";
import { parseFile } from "../src/core/cardParser";
import { buildRecallLine } from "../src/core/recallInsert";
import { planRemoteCloses } from "../src/core/remoteClose";
import { buildCardIndex } from "../src/core/cardIndex";

describe("recall lines carry identity (B1)", () => {
	it("parses operational tags, status and alias of a recall line", () => {
		const text = [
			"# A",
			"[[m#^card-1|Fix the roof]] %%recall:2026-11-11 10:00%% #calling #Urgent",
			"[[m#^card-1]] %%recall:2026-11-12 10:00%% #closed-card",
			"[[m#^card-1|x]] %%recall:2026-11-13 10:00%% #open-card #calling",
		].join("\n");
		const [a, b, c] = parseFile(text, "n.md").recalls;
		expect(a).toMatchObject({ tags: ["#calling", "#urgent"], status: null, alias: "Fix the roof", closes: false });
		expect(b).toMatchObject({ tags: [], status: "closed", alias: null, closes: true });
		expect(c).toMatchObject({ tags: ["#calling"], status: "open" });
	});

	it("builds recall lines with the card's tags, and #closed-card only when closed", () => {
		const card = { id: "card-1", title: "Fix [the] roof | now", tags: ["#calling", "#urgent"], status: "open" as const };
		expect(buildRecallLine(card, "2026-11-04 Reunião", "2026-11-11 10:00")).toBe(
			"[[2026-11-04 Reunião#^card-1|Fix the roof now]] %%recall:2026-11-11 10:00%% #calling #urgent",
		);
		expect(buildRecallLine({ ...card, tags: [], status: "closed" }, "m", "2026-11-11 10:00")).toBe(
			"[[m#^card-1|Fix the roof now]] %%recall:2026-11-11 10:00%% #closed-card",
		);
	});

	it("a built recall line parses back to the same identity and keeps remote close working", () => {
		const line = buildRecallLine({ id: "card-1", title: "T", tags: ["#calling"], status: "closed" }, "m", "2026-11-11 10:00");
		const parsed = parseFile("# A\nT #open-card ^card-1\n# B\n" + line, "m.md");
		expect(parsed.recalls[0]).toMatchObject({ tags: ["#calling"], status: "closed", closes: true, alias: "T" });
		const index = buildCardIndex([{ parsed, openedAt: null }]);
		expect(planRemoteCloses([...index.cards.values()], new Set()).toClose.map(c => c.id)).toEqual(["card-1"]);
	});
});
