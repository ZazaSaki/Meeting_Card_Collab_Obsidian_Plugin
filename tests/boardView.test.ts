import { describe, expect, it } from "vitest";
import { boardColumns, cardMatches } from "../src/core/boardView";
import { buildCardIndex } from "../src/core/cardIndex";
import { parseFile } from "../src/core/cardParser";
import { DEFAULT_BOARD } from "../src/core/boardFile";
import { pendingTopicsPreset } from "../src/core/pendingTopics";

const files = [
	{ parsed: parseFile("## UA\nBudget #open-card #calling ^card-1\n\n## CM\nAgenda #open-card ^card-2\n\n## Old\nOld #closed-card ^card-3", "Atas/2026-11-04.md"), openedAt: "2026-11-04" },
	{ parsed: parseFile("## UA\n[[2026-11-04#^card-1|Budget]] %%recall:2026-11-18 10:15%%\n- quote", "Atas/2026-11-18.md"), openedAt: "2026-11-18" },
];
const cards = [...buildCardIndex(files).cards.values()];
const fileDates = files.map(f => ({ path: f.parsed.path, date: f.openedAt }));
const fileDate = (p: string) => fileDates.find(f => f.path === p)?.date ?? null;

describe("boardColumns", () => {
	it("assigns each card to one column of a rule preset", () => {
		const preset = DEFAULT_BOARD.presets[0];
		const { columns } = boardColumns(cards, preset, fileDates, fileDate);
		expect(columns.get("col-calling")?.map(c => c.id)).toEqual(["card-1"]);
		expect(columns.get("col-open")?.map(c => c.id)).toEqual(["card-2"]);
		expect(columns.get("col-closed")?.map(c => c.id)).toEqual(["card-3"]);
	});

	it("splits the pending-topics smart view by the latest meeting", () => {
		const preset = pendingTopicsPreset();
		const { columns, pending } = boardColumns(cards, preset, fileDates, fileDate);
		expect(pending?.latestPath).toBe("Atas/2026-11-18.md");
		expect(columns.get("view-pending-todo")?.map(c => c.id)).toEqual(["card-2"]);
		expect(columns.get("view-pending-done")?.map(c => c.id)).toEqual(["card-1"]);
	});

	it("filters with the same query rules as the sidebar", () => {
		const { columns } = boardColumns(cards, DEFAULT_BOARD.presets[0], fileDates, fileDate, "#call");
		expect([...columns.values()].flat().map(c => c.id)).toEqual(["card-1"]);
		expect(cardMatches(cards[1], "agenda")).toBe(true);
		expect(cardMatches(cards[1], "#open")).toBe(true);
	});
});
