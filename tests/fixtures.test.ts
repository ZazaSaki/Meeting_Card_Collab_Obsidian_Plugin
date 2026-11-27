// The trial-vault fixtures parse the way the manual verification checklist (plan1.md) expects.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { parseFile } from "../src/core/cardParser";
import { buildCardIndex } from "../src/core/cardIndex";
import { dateFromFileName } from "../src/core/syntax";

const DIR = join(__dirname, "fixtures/vault/Atas");

export function loadFixtureFiles(): { path: string; text: string }[] {
	return readdirSync(DIR)
		.filter(f => f.endsWith(".md"))
		.sort()
		.map(f => ({ path: "Atas/" + f, text: readFileSync(join(DIR, f), "utf8") }));
}

describe("trial vault fixtures", () => {
	it("hold open and closed cards with recalls under matching and non-matching headings", () => {
		const files = loadFixtureFiles();
		expect(files.length).toBeGreaterThanOrEqual(4);
		const index = buildCardIndex(files.map(f => ({ parsed: parseFile(f.text, f.path), openedAt: dateFromFileName(f.path) })));
		const k = index.cards.get("card-k3x9f2")!;
		expect(k.status).toBe("open");
		expect(k.tags).toEqual(["#calling"]);
		expect(k.recalls.length).toBe(3);
		expect(index.cards.get("card-le0001")!.status).toBe("closed");
		expect(index.duplicates).toEqual([]);
		const recallSlugs = files.flatMap(f => parseFile(f.text, f.path).recalls.filter(r => r.cardId === "card-k3x9f2").map(r => r.hierarchy.slug));
		expect(recallSlugs).toContain("aveiro");
		expect(recallSlugs).toContain("aveiro/university-of-aveiro/prof-silva");
	});
});
