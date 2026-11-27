// plan1 verification checklist items 2–5, run through the real glue (store → TicketSync →
// MarkdownMutator → change log, with RemoteCloser) on a copy of the fixture vault.
import { describe, expect, it } from "vitest";
import { Harness, makeHarness, sleep } from "./harness";

const ORIGIN = "Atas/2026-11-04 Reunião.md";
const R11 = "Atas/2026-11-11 Reunião.md";
const R18 = "Atas/2026-11-18 Reunião.md";
const NEWEST = "Atas/2026-11-25 Reunião.md";
const K_RECALL = "[[2026-11-04 Reunião#^card-k3x9f2|Confirm lab equipment budget]] %%recall:2026-11-25 14:00%%";

function lineOf(h: Harness, path: string, needle: string): number {
	return h.read(path).split("\n").findIndex(l => l.includes(needle));
}

function totalWrites(h: Harness): number {
	let n = 0;
	h.app.vault.writes.forEach(v => (n += v));
	return n;
}

/** checklist item 5: nothing else gets written or logged during the next few seconds */
async function expectQuiet(h: Harness, ms = 2500) {
	const writes = totalWrites(h);
	const entries = (await h.changeLog.entries()).length;
	await sleep(ms);
	expect(totalWrites(h)).toBe(writes);
	expect((await h.changeLog.entries()).length).toBe(entries);
}

describe("ticket sync in the fixture vault", () => {
	it("2. a tag added on the newest recall reaches the origin and older recalls once the cursor leaves", async () => {
		const h = await makeHarness();
		const line = lineOf(h, NEWEST, K_RECALL);
		h.moveCursor(NEWEST, line);
		await h.write(NEWEST, h.read(NEWEST).replace(K_RECALL, K_RECALL + " #urgent"));
		await sleep(2000); // idle timer fired, but the cursor is still on the line
		expect(h.read(ORIGIN)).not.toContain("#urgent");

		h.moveCursor(NEWEST, line + 1);
		await sleep(600);
		expect(h.read(ORIGIN)).toContain("Confirm lab equipment budget #open-card #calling #urgent ^card-k3x9f2");
		expect(h.read(R11)).toContain("%%recall:2026-11-11 10:00%% #urgent");
		expect(h.read(R18)).toContain("%%recall:2026-11-18 09:30%% #urgent");
		const entries = await h.changeLog.entries();
		expect(entries.length).toBe(1);
		expect(entries[0]).toMatchObject({ actor: "auto", action: "ticket-sync", filesAffected: 3 });
		expect(entries[0].summary).toBe("#urgent added on ^card-k3x9f2 → 3 mentions, 3 files");
		await expectQuiet(h);
	}, 15000);

	it("live sync: a change typed by a collaborator is not propagated again from this vault", async () => {
		const h = await makeHarness();
		const seen: string[] = [];
		h.ticketSync.remoteCheck = () => (before, after) => {
			seen.push(`${after.file}:${before.tags.join(" ")}→${after.tags.join(" ")}`);
			return true; // the collaborator typed it; their vault propagates it
		};
		h.moveCursor(null, null);
		await h.write(NEWEST, h.read(NEWEST).replace(K_RECALL, K_RECALL + " #urgent"));
		await sleep(2200);
		expect(seen.length).toBe(1);
		expect(h.read(ORIGIN)).not.toContain("#urgent");
		expect(h.read(R11)).not.toContain("#urgent");
		expect((await h.changeLog.entries()).length).toBe(0);
		// a later local change of the same mention still propagates
		h.ticketSync.remoteCheck = () => null;
		await h.write(NEWEST, h.read(NEWEST).replace(K_RECALL + " #urgent", K_RECALL + " #urgent #waiting"));
		await sleep(2200);
		expect(h.read(ORIGIN)).toContain("#waiting");
		expect(h.read(ORIGIN)).not.toContain("#urgent");
	}, 15000);

	it("3. #closed-card on a recall closes the origin and is copied; erasing it re-opens", async () => {
		const h = await makeHarness();
		h.moveCursor(null, null);
		await h.write(NEWEST, h.read(NEWEST).replace(K_RECALL, K_RECALL + " #closed-card"));
		await sleep(2200);
		expect(h.read(ORIGIN)).toContain("Confirm lab equipment budget #closed-card #calling ^card-k3x9f2");
		expect(h.read(R11)).toContain("%%recall:2026-11-11 10:00%% #closed-card");
		expect(h.read(R18)).toContain("%%recall:2026-11-18 09:30%% #closed-card");
		const actions = (await h.changeLog.entries()).map(e => e.action).sort();
		expect(actions).toEqual(["remote-close", "ticket-sync"]);
		await expectQuiet(h);

		await h.write(NEWEST, h.read(NEWEST).replace(K_RECALL + " #closed-card", K_RECALL));
		await sleep(2200);
		expect(h.read(ORIGIN)).toContain("Confirm lab equipment budget #open-card #calling ^card-k3x9f2");
		expect(h.read(R11)).not.toContain("#closed-card");
		expect(h.read(R18)).not.toContain("card-k3x9f2|Confirm lab equipment budget]] %%recall:2026-11-18 09:30%% #closed-card");
		await expectQuiet(h);
	}, 20000);

	it("4. a recall block moved under another H2 (cut, then paste) moves the other mentions", async () => {
		const h = await makeHarness();
		const text = h.read(NEWEST);
		const block = K_RECALL + "\nBudget approved by the board.\n";
		expect(text).toContain(block);
		// cut …
		h.moveCursor(NEWEST, 3);
		await h.write(NEWEST, text.replace(block, ""));
		await sleep(2000);
		// … and paste under "## Câmara de Aveiro"
		const cut = h.read(NEWEST);
		await h.write(NEWEST, cut.replace("Plan received.\n", "Plan received.\n\n" + block));
		h.moveCursor(NEWEST, lineOf(h, NEWEST, "Plan received.")); // a text line, outside the pasted block
		await sleep(2200);

		const origin = h.read(ORIGIN);
		expect(origin).toMatch(/## Câmara de Aveiro\nApprove event space[^]*### Prof\. Silva\nConfirm lab equipment budget/);
		expect(h.store.getCard("card-k3x9f2")!.hierarchy.slug).toBe("aveiro/camara-de-aveiro/prof-silva");
		// 11-11 had no "## Câmara de Aveiro": created
		expect(h.read(R11)).toMatch(/## Câmara de Aveiro\n\[\[2026-11-04 Reunião#\^card-k3x9f2\|Confirm lab equipment budget\]\] %%recall:2026-11-11 10:00%%\nNew quote: €4,150\./);
		// 11-18 recall (under "# Aveiro" only) now sits under its existing "## Câmara de Aveiro"
		expect(h.read(R18)).toMatch(/## Câmara de Aveiro\n[^]*%%recall:2026-11-18 09:40%%[^]*\n\[\[2026-11-04 Reunião#\^card-k3x9f2\|Confirm lab equipment budget\]\] %%recall:2026-11-18 09:30%%\nSilva will call the vendor\./);
		const entries = await h.changeLog.entries();
		expect(entries.length).toBe(1);
		expect(entries[0].summary).toBe("moved to Aveiro › Câmara de Aveiro on ^card-k3x9f2 → 3 mentions, 3 files");
		await expectQuiet(h);
	}, 20000);

	it("a header rename is not a ticket move, and 'ask' / 'off' modes don't write on their own", async () => {
		let asked: (() => Promise<void>) | null = null;
		const h = await makeHarness(undefined, { ask: (_p, apply) => (asked = apply) });
		await h.headerOps.renameEverywhere([{ level: 1, text: "Aveiro" }, { level: 2, text: "University of Aveiro" }], "Universidade de Aveiro");
		await sleep(2000);
		expect((await h.changeLog.entries()).map(e => e.action)).toEqual(["rename-heading"]);

		h.mode = "ask";
		const writes = totalWrites(h);
		await h.write(NEWEST, h.read(NEWEST).replace("%%recall:2026-11-25 14:00%%", "%%recall:2026-11-25 14:00%% #waiting"));
		await sleep(2000);
		expect(totalWrites(h)).toBe(writes);
		expect(asked).not.toBeNull();
		await asked!();
		expect(h.read(ORIGIN)).toContain("#calling #waiting ^card-k3x9f2");

		h.mode = "off";
		await h.write(NEWEST, h.read(NEWEST).replace("%%recall:2026-11-25 14:00%% #waiting", "%%recall:2026-11-25 14:00%%"));
		await sleep(2000);
		expect(h.read(ORIGIN)).toContain("#calling #waiting ^card-k3x9f2");
	}, 20000);
});
