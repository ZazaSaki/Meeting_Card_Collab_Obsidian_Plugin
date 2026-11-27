// Change-log storage (plan1 §C2): `<plugin dir>/changelog.jsonl`, appended through the vault
// adapter — never inside the minutes folder. Fed by MarkdownMutator's operation sink.

import { DataAdapter, Events } from "obsidian";
import { ChangeLogEntry, DEFAULT_ROTATION, makeEntry, parseLog, rotateLog, RotationLimits, serializeEntry } from "../core/changeLog";
import { FinishedOperation } from "./MarkdownMutator";

const ROTATE_EVERY = 100; // appends between size checks

export class ChangeLog extends Events {
	private queue: Promise<void> = Promise.resolve();
	private sinceCheck = ROTATE_EVERY; // check once on the first append

	constructor(private adapter: DataAdapter, readonly path: string, private limits: RotationLimits = DEFAULT_ROTATION) {
		super();
	}

	/** Turn a finished mutator operation into one log entry. */
	record(op: FinishedOperation): Promise<void> {
		const entry = makeEntry(op.meta, op.writes, { details: op.notes });
		return entry ? this.append(entry) : Promise.resolve();
	}

	append(entry: ChangeLogEntry): Promise<void> {
		// serialize appends so concurrent operations never interleave inside a line
		this.queue = this.queue.then(async () => {
			try {
				if (++this.sinceCheck >= ROTATE_EVERY) {
					this.sinceCheck = 0;
					await this.rotate();
				}
				const line = serializeEntry(entry);
				if (await this.adapter.exists(this.path)) await this.adapter.append(this.path, line);
				else await this.adapter.write(this.path, line);
				this.trigger("appended", entry);
			} catch (e) {
				console.error("Meeting Composer: could not write the change log", e);
			}
		});
		return this.queue;
	}

	private async rotate(): Promise<void> {
		if (!(await this.adapter.exists(this.path))) return;
		const next = rotateLog(await this.adapter.read(this.path), this.limits);
		if (next !== null) await this.adapter.write(this.path, next);
	}

	/** Every entry, newest first. */
	async entries(): Promise<ChangeLogEntry[]> {
		await this.queue;
		if (!(await this.adapter.exists(this.path))) return [];
		return parseLog(await this.adapter.read(this.path)).reverse();
	}
}
