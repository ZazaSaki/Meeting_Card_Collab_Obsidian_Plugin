import { describe, expect, it } from "vitest";
import { parseFile } from "../src/core/cardParser";
import {
	applySyncActions,
	CardSyncPlan,
	changedMentions,
	describePlan,
	planTicketSync,
	sameMentions,
	snapshotMentions,
	Snapshot,
} from "../src/core/ticketSync";
import { moveRecallToHeading, setRecallAlias, setRecallStatus, addRecallTag, removeRecallTag, locateRecall } from "../src/core/mutations";

type Files = Record<string, string>;

const BASE: Files = {
	"Atas/2026-11-04 R.md": [
		"# Aveiro",
		"## University of Aveiro",
		"### Prof. Silva",
		"Confirm lab budget #open-card #calling ^card-k3",
		"",
		"Quote €4,500.",
		"",
		"# Coimbra",
		"## Câmara Municipal",
		"Room #open-card ^card-c1",
	].join("\n"),
	"Atas/2026-11-11 R.md": [
		"# Aveiro",
		"## University of Aveiro",
		"### Prof. Silva",
		"[[2026-11-04 R#^card-k3|Confirm lab budget]] %%recall:2026-11-11 10:00%%",
		"New quote.",
		"",
		"# Coimbra",
		"## Câmara Municipal",
		"[[2026-11-04 R#^card-c1|Room]] %%recall:2026-11-11 10:05%%",
	].join("\n"),
	"Atas/2026-11-18 R.md": [
		"# Aveiro",
		"[[2026-11-04 R#^card-k3|Confirm lab budget]] %%recall:2026-11-18 09:30%% #calling",
		"Silva will call.",
		"",
		"## Notas",
		"Nothing.",
	].join("\n"),
	"Atas/2026-11-25 R.md": [
		"# Aveiro",
		"## University of Aveiro",
		"### Prof. Silva",
		"[[2026-11-04 R#^card-k3|Confirm lab budget]] %%recall:2026-11-25 14:00%% #calling",
		"Approved.",
		"",
		"## Câmara de Aveiro",
		"Other notes.",
	].join("\n"),
};

const NEWEST = "Atas/2026-11-25 R.md";

function snap(files: Files): Snapshot {
	return snapshotMentions(Object.entries(files).map(([p, t]) => parseFile(t, p)));
}

function edit(files: Files, path: string, fn: (t: string) => string): Files {
	return { ...files, [path]: fn(files[path]) };
}

function applyPlans(files: Files, plans: CardSyncPlan[]): Files {
	const out = { ...files };
	const actions = plans.flatMap(p => p.actions);
	for (const path of new Set(actions.map(a => a.target.file))) out[path] = applySyncActions(out[path], path, actions).text;
	return out;
}

/** plan → apply → re-snapshot → plan again (with the written files as "changed"): must be empty */
function expectNoLoop(before: Files, after: Files, changed: string[]): Files {
	const plans = planTicketSync(snap(before), snap(after), changed);
	const applied = applyPlans(after, plans);
	const written = [...new Set(plans.flatMap(p => p.actions.map(a => a.target.file)))];
	expect(planTicketSync(snap(after), snap(applied), written)).toEqual([]);
	// idempotent: applying the same plan again changes nothing
	expect(applyPlans(applied, plans)).toEqual(applied);
	return applied;
}

describe("snapshot", () => {
	it("collects origin and recall mentions with stable keys", () => {
		const s = snap(BASE);
		const k3 = [...s.values()].flatMap(f => f.mentions).filter(m => m.cardId === "card-k3");
		expect(k3.map(m => [m.kind, m.file, m.status, m.tags.join(" ")])).toEqual([
			["origin", "Atas/2026-11-04 R.md", "open", "#calling"],
			["recall", "Atas/2026-11-11 R.md", "open", ""],
			["recall", "Atas/2026-11-18 R.md", "open", "#calling"],
			["recall", "Atas/2026-11-25 R.md", "open", "#calling"],
		]);
		expect(k3[3].key).toBe("card-k3|Atas/2026-11-25 R.md|r|2026-11-25 14:00|0");
		// moving text around without touching identity keeps the snapshot equal
		const moved = edit(BASE, NEWEST, t => "Intro line\n\n" + t);
		expect(sameMentions(snap(BASE).get(NEWEST), snap(moved).get(NEWEST))).toBe(true);
	});
});

describe("planTicketSync: tags", () => {
	it("a tag added on the newest recall reaches the origin and every older recall", () => {
		const next = edit(BASE, NEWEST, t => t.replace("%%recall:2026-11-25 14:00%% #calling", "%%recall:2026-11-25 14:00%% #calling #urgent"));
		const plans = planTicketSync(snap(BASE), snap(next), [NEWEST]);
		expect(plans).toHaveLength(1);
		expect(plans[0].actions.map(a => [a.type, a.target.file, a.target.kind])).toEqual([
			["add-tag", "Atas/2026-11-04 R.md", "origin"],
			["add-tag", "Atas/2026-11-11 R.md", "recall"],
			["add-tag", "Atas/2026-11-18 R.md", "recall"],
		]);
		expect(describePlan(plans[0])).toBe("#urgent added on ^card-k3 → 3 mentions, 3 files");
		const applied = expectNoLoop(BASE, next, [NEWEST]);
		expect(applied["Atas/2026-11-04 R.md"]).toContain("Confirm lab budget #open-card #calling #urgent ^card-k3");
		// the tag-less old recall gets the new tag only (no opinion on #calling before)
		expect(applied["Atas/2026-11-11 R.md"]).toContain("%%recall:2026-11-11 10:00%% #urgent\n");
		// the other card is untouched
		expect(applied["Atas/2026-11-11 R.md"]).toContain("[[2026-11-04 R#^card-c1|Room]] %%recall:2026-11-11 10:05%%");
	});

	it("a removed tag is removed elsewhere, unrelated tags survive", () => {
		const start = edit(BASE, "Atas/2026-11-04 R.md", t => t.replace("#calling ^card-k3", "#calling #waiting ^card-k3"));
		const next = edit(start, NEWEST, t => t.replace("14:00%% #calling", "14:00%%"));
		const applied = expectNoLoop(start, next, [NEWEST]);
		expect(applied["Atas/2026-11-04 R.md"]).toContain("Confirm lab budget #open-card #waiting ^card-k3");
		expect(applied["Atas/2026-11-18 R.md"]).toContain("%%recall:2026-11-18 09:30%%\nSilva");
	});

	it("tags edited on the origin card reach every recall", () => {
		const next = edit(BASE, "Atas/2026-11-04 R.md", t => t.replace("#calling ^card-k3", "#calling #board ^card-k3"));
		const plans = planTicketSync(snap(BASE), snap(next), ["Atas/2026-11-04 R.md"]);
		expect(plans[0].mentions).toBe(3);
		expectNoLoop(BASE, next, ["Atas/2026-11-04 R.md"]);
	});

	it("ignores files that were not edited, new mentions and unchanged mentions", () => {
		const next = edit(BASE, NEWEST, t => t + "\n[[2026-11-04 R#^card-k3|X]] %%recall:2026-11-26 10:00%% #new");
		expect(planTicketSync(snap(BASE), snap(next), [NEWEST])).toEqual([]);
		const tagged = edit(BASE, NEWEST, t => t.replace("14:00%% #calling", "14:00%% #calling #urgent"));
		expect(planTicketSync(snap(BASE), snap(tagged), ["Atas/2026-11-11 R.md"])).toEqual([]);
		expect(changedMentions(snap(BASE).get(NEWEST), snap(tagged).get(NEWEST)).map(m => m.cardId)).toEqual(["card-k3"]);
	});
});

describe("planTicketSync: status", () => {
	it("#closed-card on a recall closes the origin and is copied to the other recalls; erasing it re-opens", () => {
		const closed = edit(BASE, NEWEST, t => t.replace("14:00%% #calling", "14:00%% #calling #closed-card"));
		const plans = planTicketSync(snap(BASE), snap(closed), [NEWEST]);
		expect(plans[0].changes).toEqual(["closed"]);
		const applied = expectNoLoop(BASE, closed, [NEWEST]);
		expect(applied["Atas/2026-11-04 R.md"]).toContain("Confirm lab budget #closed-card #calling ^card-k3");
		expect(applied["Atas/2026-11-11 R.md"]).toContain("%%recall:2026-11-11 10:00%% #closed-card");
		expect(applied["Atas/2026-11-18 R.md"]).toContain("%%recall:2026-11-18 09:30%% #calling #closed-card");

		const reopened = edit(applied, NEWEST, t => t.replace(" #closed-card", ""));
		const back = expectNoLoop(applied, reopened, [NEWEST]);
		expect(back["Atas/2026-11-04 R.md"]).toContain("Confirm lab budget #open-card #calling ^card-k3");
		expect(back["Atas/2026-11-11 R.md"]).not.toContain("#closed-card");
		expect(back["Atas/2026-11-18 R.md"]).not.toContain("#closed-card");
	});

	it("closing the origin card by hand marks the recalls closed", () => {
		const next = edit(BASE, "Atas/2026-11-04 R.md", t => t.replace("budget #open-card", "budget #closed-card"));
		const applied = expectNoLoop(BASE, next, ["Atas/2026-11-04 R.md"]);
		expect(applied[NEWEST]).toContain("14:00%% #calling #closed-card");
	});

	it("several mentions changed at once: the newest recall wins and the conflict is reported", () => {
		let next = edit(BASE, NEWEST, t => t.replace("14:00%% #calling", "14:00%% #calling #closed-card"));
		next = edit(next, "Atas/2026-11-04 R.md", t => t.replace("#calling ^card-k3", "^card-k3"));
		next = edit(next, "Atas/2026-11-18 R.md", t => t.replace("09:30%% #calling", "09:30%% #calling #closed-card"));
		next = edit(next, NEWEST, t => t.replace("14:00%% #calling #closed-card", "14:00%% #calling #closed-card #keep"));
		const plans = planTicketSync(snap(BASE), snap(next), ["Atas/2026-11-04 R.md", "Atas/2026-11-18 R.md", NEWEST]);
		expect(plans[0].changes).toEqual(["closed", "#calling removed", "#keep added"]);
		expect(plans[0].conflicts).toEqual([]);
		// a real conflict: origin removes #calling, newest recall adds it back
		const a = edit(BASE, "Atas/2026-11-04 R.md", t => t.replace("#calling ^card-k3", "^card-k3"));
		const b = edit(a, NEWEST, t => t.replace("14:00%% #calling", "14:00%% #calling #x"));
		const start = edit(BASE, NEWEST, t => t.replace("14:00%% #calling", "14:00%%"));
		const p2 = planTicketSync(snap(start), snap(edit(b, NEWEST, t => t)), ["Atas/2026-11-04 R.md", NEWEST]);
		expect(p2[0].conflicts[0]).toMatch(/^#calling: the recall of 2026-11-25 14:00 .* \(added\) wins over the card in .* \(removed\)$/);
		const applied = applyPlans(b, p2);
		expect(applied["Atas/2026-11-04 R.md"]).toContain("#calling");
	});
});

describe("planTicketSync: headings", () => {
	it("a recall moved under another H2 moves the origin and the earlier recalls, creating headings", () => {
		// move the newest recall block from Aveiro › UA › Prof. Silva to Aveiro › Câmara de Aveiro
		const lines = BASE[NEWEST].split("\n");
		const block = lines.splice(3, 2); // recall line + history
		const at = lines.indexOf("Other notes.") + 1;
		lines.splice(at, 0, "", ...block);
		const next = { ...BASE, [NEWEST]: lines.join("\n") };
		const plans = planTicketSync(snap(BASE), snap(next), [NEWEST]);
		expect(plans[0].changes).toEqual(["moved to Aveiro › Câmara de Aveiro"]);
		expect(plans[0].actions.map(a => [a.type, a.target.file])).toEqual([
			["move-to-heading", "Atas/2026-11-04 R.md"],
			["move-to-heading", "Atas/2026-11-11 R.md"],
			["move-to-heading", "Atas/2026-11-18 R.md"],
		]);
		const applied = applyPlans(next, plans);
		const after = snap(applied);
		const slugs = [...after.values()].flatMap(f => f.mentions).filter(m => m.cardId === "card-k3").map(m => m.slug);
		// the origin keeps its own H3 under the new H2; recalls sit right under the new H2
		expect(slugs).toEqual([
			"aveiro/camara-de-aveiro/prof-silva",
			"aveiro/camara-de-aveiro",
			"aveiro/camara-de-aveiro",
			"aveiro/camara-de-aveiro",
		]);
		expect(applied["Atas/2026-11-11 R.md"]).toContain("## Câmara de Aveiro\n[[2026-11-04 R#^card-k3|Confirm lab budget]] %%recall:2026-11-11 10:00%%\nNew quote.");
		// the old heading block stays, the other card is untouched
		expect(applied["Atas/2026-11-11 R.md"]).toContain("# Coimbra\n## Câmara Municipal\n[[2026-11-04 R#^card-c1|Room]]");
		// 2026-11-18 had no "## Câmara de Aveiro": created under # Aveiro, after its existing children
		expect(applied["Atas/2026-11-18 R.md"]).toContain("## Notas\nNothing.\n\n## Câmara de Aveiro\n[[2026-11-04 R#^card-k3");
		// no loop: re-planning with the written files yields nothing
		const written = [...new Set(plans.flatMap(p => p.actions.map(a => a.target.file)))];
		expect(planTicketSync(snap(next), after, written)).toEqual([]);
	});

	it("editing the heading line itself (old path gone) is a rename, not a move", () => {
		const next = edit(BASE, NEWEST, t => t.replace("### Prof. Silva", "### Prof.ª Silva"));
		expect(planTicketSync(snap(BASE), snap(next), [NEWEST])).toEqual([]);
	});

	it("editing the heading above only one block of a repeated path is a move", () => {
		const start = edit(BASE, NEWEST, t => t + "\n\n# Aveiro\n## University of Aveiro\n### Prof. Silva\nmore notes");
		const next = edit(start, NEWEST, t => t.replace("## University of Aveiro\n### Prof. Silva\n[[", "## Reitoria\n### Prof. Silva\n[["));
		const plans = planTicketSync(snap(start), snap(next), [NEWEST]);
		expect(plans[0].changes).toEqual(["moved to Aveiro › Reitoria › Prof. Silva"]);
	});
});

describe("planTicketSync: title", () => {
	it("a new title on the origin updates every recall alias", () => {
		const next = edit(BASE, "Atas/2026-11-04 R.md", t => t.replace("Confirm lab budget #open-card", "Confirm lab equipment budget #open-card"));
		const applied = expectNoLoop(BASE, next, ["Atas/2026-11-04 R.md"]);
		expect(applied[NEWEST]).toContain("[[2026-11-04 R#^card-k3|Confirm lab equipment budget]]");
		expect(applied["Atas/2026-11-11 R.md"]).toContain("[[2026-11-04 R#^card-k3|Confirm lab equipment budget]]");
	});

	it("removing an alias is no opinion", () => {
		const next = edit(BASE, NEWEST, t => t.replace("|Confirm lab budget]]", "]]"));
		expect(planTicketSync(snap(BASE), snap(next), [NEWEST])).toEqual([]);
	});
});

describe("recall mutations", () => {
	const T = "# A\n[[m#^card-1|T]] %%recall:2026-11-11 10:00%% #calling\nhistory\n\n[[m#^card-1|T]] %%recall:2026-11-11 10:00%%\n## B\nx";
	const r0 = { timestamp: "2026-11-11 10:00", ordinal: 0 };
	const r1 = { timestamp: "2026-11-11 10:00", ordinal: 1 };

	it("locates recalls by timestamp and ordinal", () => {
		expect(locateRecall(T, "card-1", r1)!.line).toBe(4);
		expect(locateRecall(T, "card-1", { timestamp: "2020-01-01 00:00", ordinal: 0 })).toBeNull();
	});

	it("sets status, tags and alias idempotently", () => {
		const c = setRecallStatus(T, "card-1", r0, "closed");
		expect(c.split("\n")[1]).toBe("[[m#^card-1|T]] %%recall:2026-11-11 10:00%% #calling #closed-card");
		expect(setRecallStatus(c, "card-1", r0, "closed")).toBe(c);
		expect(setRecallStatus(c, "card-1", r0, "open")).toBe(T);
		const o = setRecallStatus("[[m#^card-1]] %%recall:x%% #open-card", "card-1", { timestamp: null, ordinal: 0 }, "closed");
		expect(o).toBe("[[m#^card-1]] %%recall:x%% #closed-card");
		const t = addRecallTag(T, "card-1", r1, "urgent");
		expect(t.split("\n")[4]).toBe("[[m#^card-1|T]] %%recall:2026-11-11 10:00%% #urgent");
		expect(removeRecallTag(t, "card-1", r1, "#urgent")).toBe(T);
		expect(setRecallAlias(T, "card-1", r0, "New [title]").split("\n")[1]).toBe("[[m#^card-1|New title]] %%recall:2026-11-11 10:00%% #calling");
		expect(setRecallAlias("[[m#^card-1]] %%recall:x%%", "card-1", { timestamp: null, ordinal: 0 }, "T")).toBe("[[m#^card-1|T]] %%recall:x%%");
	});

	it("moves a recall block, creating missing headings, and keeps CRLF", () => {
		const moved = moveRecallToHeading(T, "card-1", r0, [{ level: 1, text: "A" }, { level: 2, text: "B" }]);
		expect(moved).toBe("# A\n[[m#^card-1|T]] %%recall:2026-11-11 10:00%%\n## B\nx\n\n[[m#^card-1|T]] %%recall:2026-11-11 10:00%% #calling\nhistory");
		expect(moveRecallToHeading(moved, "card-1", { timestamp: "2026-11-11 10:00", ordinal: 1 }, [{ level: 1, text: "A" }, { level: 2, text: "B" }])).toBe(moved);
		const created = moveRecallToHeading(T.replace(/\n/g, "\r\n"), "card-1", r0, [{ level: 1, text: "Z" }, { level: 2, text: "Y" }]);
		expect(created).toContain("x\r\n\r\n# Z\r\n## Y\r\n[[m#^card-1|T]] %%recall:2026-11-11 10:00%% #calling\r\nhistory");
	});
});
