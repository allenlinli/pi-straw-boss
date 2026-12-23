import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { storeDirFor } from "@weihung1017/work-store";
import { sideFile, writeSide } from "../src/pool/side.ts";
import { claimItem, finishItem, poolDir, poolKey, postItem, preparePost, readItems, readPools, storeOf } from "../src/pool/store.ts";
import { createPoolReader } from "../src/pool/reader.ts";

function world() {
	const dir = mkdtempSync(join(tmpdir(), "sb-reader-")), project = mkdtempSync(join(tmpdir(), "sb-project-")), now = 1_780_000_000_000;
	const key = poolKey(project).key, folder = poolDir(dir, key), reader = createPoolReader(dir);
	const post = (subject: string) => postItem(dir, { project, task: { subject }, now, by: "boss" });
	const read = () => reader.read(key), match = () => {
		assert.deepEqual(reader.projects(), readPools(dir));
		assert.deepEqual(read().items, readItems(dir, key));
	};
	return { dir, project, key, folder, reader, read, match, post, now };
}

test("one work-store read per record, including the link resolver, until a file changes", t => {
	const w = world(), a = w.post("first"), b = w.post("second"), store = storeOf(w.project);
	const get = t.mock.method(store, "get"), list = t.mock.method(store, "list");
	for (let i = 0; i < 6; i++) {
		const snap = w.read();
		assert.equal(snap.items.length, 2);
		assert.equal(snap.links()(`item:${a.id}`), "open");
	}
	assert.equal(get.mock.callCount() + 2 * list.mock.callCount(), 2);
	const claimed = claimItem(w.dir, w.key, b.id, { by: "s", now: w.now });
	assert.ok("n" in claimed);
	finishItem(w.dir, w.key, b.id, { n: claimed.n, now: w.now });
	get.mock.resetCalls(); list.mock.resetCalls();
	const next = w.read();
	assert.equal(next.links()(`item:${b.id}`), "landed");
	assert.equal(next.items.find(i => i.id === b.id)?.state, "done");
	assert.deepEqual(get.mock.calls.map(c => c.arguments[0]), [b.id]);
	assert.equal(list.mock.callCount(), 0);
});

test("project, record and sidecar changes: same size and mtime, atomic replacement, removal and addition", () => {
	const w = world(); w.match();
	const it = w.post("alpha"), record = join(storeDirFor(w.project).dir, "records", `${it.id}.json`), side = sideFile(w.folder, it.id);
	const fixed = new Date(w.now), stamp = (file: string) => utimesSync(file, fixed, fixed);
	const raw = readFileSync(record, "utf8");
	stamp(record); w.match();
	for (const title of ["bravo", "delta"]) {
		writeFileSync(`${record}.new`, raw.replace("alpha", title)); stamp(`${record}.new`); renameSync(`${record}.new`, record);
		assert.equal(w.read().items[0]?.task.subject, title); w.match();
	}
	writeSide(w.folder, it.id, { v: 1, runs: 1 }); stamp(side); w.match();
	writeFileSync(side, JSON.stringify({ v: 1, runs: 2 }) + "\n"); stamp(side); w.match();
	writeSide(w.folder, it.id, { v: 1, removed: true }); w.match();
	rmSync(side); w.match();
	rmSync(record); w.match();
	writeSide(w.folder, it.id, { v: 1, pending: preparePost({ project: w.project, task: { subject: "pending" }, now: w.now, by: "boss" }, it.id) }); w.match();
	writeFileSync(record, "{"); w.match();
	writeFileSync(record, raw); w.post("new"); w.match();
	const path = join(w.folder, "project.json"), project = readFileSync(path);
	rmSync(path); w.match();
	assert.equal(w.read().project, undefined);
	writeFileSync(path, "{"); w.match();
	writeFileSync(path, project); w.match();
	const other = world(); other.post("another store");
	const [listed] = w.reader.projects();
	writeFileSync(path, JSON.stringify({ project: other.project }));
	const swapped = w.reader.read(listed!.key);
	assert.equal(swapped.project, other.project);
	assert.equal(swapped.items[0]?.task.subject, "another store");
	w.match();
});

test("link tombs see a same-length in-place rewrite even at the same mtime", () => {
	const w = world(); w.post("active");
	const path = join(storeDirFor(w.project).dir, "tombs.json"), fixed = new Date(w.now);
	for (const [state, expected] of [["done", "landed"], ["dropped", "dropped"]]) {
		writeFileSync(path, JSON.stringify({ p_aaaaaaaaaa: { state, swept: fixed.toISOString() } }).padEnd(128));
		utimesSync(path, fixed, fixed);
		assert.equal(w.read().links()("item:p_aaaaaaaaaa"), expected);
	}
	rmSync(path);
	assert.equal(w.read().links()("item:p_aaaaaaaaaa"), undefined);
});

test("link binding is lazy; a broken counter fails only the link read and a repair takes effect", () => {
	const w = world(), item = w.post("first"), counter = join(storeDirFor(w.project).dir, "counter.json");
	const value = readFileSync(counter), token = `item:${item.id}`;
	assert.equal(w.read().links()(token), "open");
	writeFileSync(counter, "{");
	assert.equal(w.read().items.length, 1);
	assert.throws(() => w.read().links(), SyntaxError);
	writeFileSync(counter, value);
	assert.equal(w.read().links()(token), "open");
});
