import { describe, expect, it } from "vitest";
import { canRevert, revertChange } from "../../src/core/changeLog";
import { makeHarness } from "./harness";

describe("change log glue", () => {
	it("logs one entry per operation (multi-file rename) and one per single edit, newest first", async () => {
		const h = await makeHarness();
		const before = h.read("Atas/2026-11-04 Reunião.md");
		await h.headerOps.renameEverywhere([{ level: 1, text: "Aveiro" }, { level: 2, text: "University of Aveiro" }], "Universidade de Aveiro");
		const card = h.store.getCard("card-co0001")!;
		await h.mutator.setStatus(card, "closed", { actor: "drawer" });
		await h.mutator.setStatus(h.store.getCard("card-co0001")!, "closed", { actor: "drawer" }); // no-op: not logged

		const entries = await h.changeLog.entries();
		expect(entries.map(e => [e.actor, e.action, e.filesAffected])).toEqual([
			["drawer", "set-status", 1],
			["settings", "rename-heading", 6],
		]);
		expect(entries[0].summary).toBe('Close "Request meeting room"');
		expect(entries[1].details?.[0]).toContain('Topic list "Organizations"');

		// entries are reversible against the files on disk
		const statusChange = entries[0].changes[0];
		const now = h.read(statusChange.path);
		expect(canRevert(statusChange, now)).toBe(true);
		const renameChange = entries[1].changes.find(c => c.path === "Atas/2026-11-04 Reunião.md")!;
		expect(revertChange(renameChange, revertChange(statusChange, now))).toBe(before);
		// stored in the plugin folder, never in the minutes folder
		expect(h.changeLog.path.startsWith(".obsidian/plugins/")).toBe(true);
	});
});
