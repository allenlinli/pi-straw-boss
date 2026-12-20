import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProcessFacts, ReadProcesses } from "../src/terminal/process-facts.ts";

/** Give each reader a controlled transport. Encode 'unreadable' as a successful
 * request whose reply fails during decoding, not as a rejected request. */
type Answer = (pane: string) => Promise<ProcessFacts | undefined | "unreadable">;
export function processReaderContract(name: string, make: (answer: Answer) => ReadProcesses) {
	const pane = "wA:p1", problem = new Error("no such pane");
	test(`${name}: each read takes one fresh observation, without filling fields or filtering PIDs`, async () => {
		const full = { shell_pid: 1, foreground_process_group_id: 2.5, foreground_processes: [
			{ pid: 1, name: "sh", argv0: "-sh", argv: ["sh", "a b"], cmdline: "sh a b" }, { pid: 2.5 }, { name: "pi" },
		] };
		const expected = [undefined, {}, { foreground_processes: [] }, full];
		const calls: string[] = [];
		const read = make(async (id) => expected[calls.push(id) - 1]);
		for (const facts of expected) assert.deepEqual(await read(pane), facts);
		assert.deepEqual(calls, expected.map(() => pane));
	});
	for (const failure of [undefined, "reject", "missing-on-error", "missing-on-rejection"] as const) {
		test(`${name}: ${failure ?? "default"} distinguishes a throw, a rejected request and an unreadable reply`, async () => {
			const thrown = make(() => { throw problem; });
			const rejected = make(() => Promise.reject(problem));
			const unreadable = make(async () => "unreadable");
			if (failure === "missing-on-rejection") assert.throws(() => thrown(pane, failure), (e) => e === problem);
			else if (failure === "missing-on-error") assert.equal(await thrown(pane, failure), undefined);
			else await assert.rejects(thrown(pane, failure), (e) => e === problem);
			if (failure === "missing-on-error" || failure === "missing-on-rejection") assert.equal(await rejected(pane, failure), undefined);
			else await assert.rejects(rejected(pane, failure), (e) => e === problem);
			if (failure === "missing-on-error") assert.equal(await unreadable(pane, failure), undefined);
			else await assert.rejects(unreadable(pane, failure), SyntaxError);
		});
	}
}
