// plan1 verification checklist, steps 1–5 in order, on the TRIAL vault (skipped unless asked):
//   scripts/setup-trial-vault.sh --reset
//   MC_TRIAL_VAULT=~/Projects/MeetingComposer-TestVault npx vitest run tests/integration/trialVault.test.ts
// The change log lands in the trial vault's .obsidian/plugins/meeting-composer/changelog.jsonl.
import { describe, expect, it } from "vitest";
import { describePreview } from "../../src/sync/HeaderOps";
import { Harness, makeHarness, sleep } from "./harness";

const ORIGIN = "Atas/2026-11-04 Reunião.md";
const R11 = "Atas/2026-11-11 Reunião.md";
const R18 = "Atas/2026-11-18 Reunião.md";
const NEWEST = "Atas/2026-11-25 Reunião.md";
const K = "[[2026-11-04 Reunião#^card-k3x9f2|Confirm lab equipment budget]] %%recall:2026-11-25 14:00%%";

const writes = (h: Harness) => [...h.app.vault.writes.values()].reduce((a, b) => a + b, 0);
async function quiet(h: Harness, label: string) {
	const w = writes(h);
	const n = (await h.changeLog.entries()).length;
	await sleep(5000);
	console.log(`  [5] after ${label}: +${writes(h) - w} writes, +${(await h.changeLog.entries()).length - n} log entries in 5 s`);
	expect(writes(h)).toBe(w);
	expect((await h.changeLog.entries()).length).toBe(n);
}
const lineOf = (h: Harness, p: string, needle: string) => h.read(p).split("\n").findIndex(l => l.includes(needle));

describe.skipIf(!process.env.MC_TRIAL_VAULT)("trial vault checklist", () => {
	it("steps 1–5", async () => {
		const h = await makeHarness();
		console.log(`Trial vault: ${h.root}`);

		// 1. rename
		const UA = [{ level: 1, text: "Aveiro" }, { level: 2, text: "University of Aveiro" }];
		const preview = await h.headerOps.preview(UA, "Universidade de Aveiro");
		console.log(`  [1] preview: ${describePreview(preview)}${preview.plan.merges ? " (merge)" : ""}`);
		const r = await h.headerOps.renameEverywhere(UA, "Universidade de Aveiro");
		console.log(`  [1] result: ${JSON.stringify(r)}`);
		let log = await h.changeLog.entries();
		console.log(`  [1] log: ${log.length} entry — ${log[0].summary} (${log[0].filesAffected} files)`);
		expect(log.length).toBe(1);
		await quiet(h, "rename");

		// 2. tags on the newest recall, cursor leaves
		const at = lineOf(h, NEWEST, K);
		h.moveCursor(NEWEST, at);
		await h.write(NEWEST, h.read(NEWEST).replace(K, K + " #urgent"));
		await sleep(2000);
		expect(h.read(ORIGIN)).not.toContain("#urgent");
		h.moveCursor(NEWEST, at + 1);
		await sleep(800);
		log = await h.changeLog.entries();
		console.log(`  [2] log: ${log[0].summary}`);
		expect(h.read(ORIGIN)).toContain("#calling #urgent ^card-k3x9f2");
		await quiet(h, "tags");

		// 3. status: close from the recall, then erase
		h.moveCursor(null, null);
		await h.write(NEWEST, h.read(NEWEST).replace(K + " #urgent", K + " #urgent #closed-card"));
		await sleep(2500);
		console.log(`  [3] origin line: ${h.read(ORIGIN).split("\n").find(l => l.includes("^card-k3x9f2"))}`);
		console.log(`  [3] log: ${(await h.changeLog.entries()).slice(0, 2).map(e => e.action + ": " + e.summary).join(" | ")}`);
		expect(h.read(ORIGIN)).toContain("#closed-card #calling #urgent ^card-k3x9f2");
		await quiet(h, "close");
		await h.write(NEWEST, h.read(NEWEST).replace(K + " #urgent #closed-card", K + " #urgent"));
		await sleep(2500);
		console.log(`  [3] origin line after erase: ${h.read(ORIGIN).split("\n").find(l => l.includes("^card-k3x9f2"))}`);
		expect(h.read(ORIGIN)).toContain("#open-card #calling #urgent ^card-k3x9f2");
		expect(h.read(R11)).not.toContain("#closed-card");
		await quiet(h, "re-open");

		// 4. move the recall block under another H2 (cut, then paste)
		const block = K + " #urgent\nBudget approved by the board.\n";
		h.moveCursor(NEWEST, 3);
		await h.write(NEWEST, h.read(NEWEST).replace(block, ""));
		await sleep(2000);
		await h.write(NEWEST, h.read(NEWEST).replace("Plan received.\n", "Plan received.\n\n" + block));
		h.moveCursor(NEWEST, lineOf(h, NEWEST, "Plan received."));
		await sleep(2500);
		log = await h.changeLog.entries();
		console.log(`  [4] log: ${log[0].summary}`);
		expect(h.store.getCard("card-k3x9f2")!.hierarchy.slug).toBe("aveiro/camara-de-aveiro/prof-silva");
		await quiet(h, "move");

		log = await h.changeLog.entries();
		console.log("  change log (newest first):");
		for (const e of log) console.log(`    ${e.time} ${e.actor.padEnd(8)} ${e.action.padEnd(14)} ${e.filesAffected} file(s)  ${e.summary}`);
	}, 120000);
});
