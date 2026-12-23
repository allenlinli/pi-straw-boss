import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { storeDirFor } from "@weihung1017/work-store";
import { boardSeam } from "../src/boardview.ts";
import { claimItem, finishItem, poolKey, postItem } from "../src/pool/store.ts";
import { poolRows } from "../src/pool/view.ts";

test("the GUI resolves waits from the same pool read and refreshes only changed records", t => {
	const state = mkdtempSync(join(tmpdir(), "sb-tick-pool-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const { project, key } = poolKey(state), now = Date.now(), common = { project, now, by: "boss" };
	const first = postItem(state, { ...common, task: { subject: "First" } });
	const child = postItem(state, { ...common, task: { subject: "Next" }, after: [first.id] });
	const seam = boardSeam({ dir: join(state, "board"), now: () => now });
	const record = (id: string) => join(storeDirFor(project).dir, "records", `${id}.json`);
	const reads = new Map<string, number>(), { readFileSync } = fs;
	t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFileSync>) => {
		const file = String(args[0]), raw = readFileSync(...args);
		reads.set(file, (reads.get(file) ?? 0) + 1);
		return raw;
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	function check() {
		const fresh = poolRows(state);
		reads.clear();
		const rows = seam.pool();
		assert.deepEqual(rows, fresh.length ? fresh : undefined);
		assert.deepEqual([...reads].filter(([, n]) => n > 1), []);
		return rows?.find(r => r.id === child.id)?.waitsOn?.[0];
	}
	assert.equal(check()?.state, "open");
	assert.equal(reads.get(record(first.id)), 1);
	assert.equal(reads.get(record(child.id)), 1);
	check();
	assert.deepEqual([...reads], []);
	claimItem(state, key, first.id, { by: "worker", now });
	check();
	assert.equal(reads.get(record(first.id)), 1);
	assert.equal(reads.has(record(child.id)), false);
	assert.equal(finishItem(state, key, first.id, { n: 1, now })?.state, "done");
	assert.equal(check()?.state, "landed");
	rmSync(record(first.id));
	assert.notEqual(check()?.state, "landed");
});
