import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { claimItem, postItem, readPools, storeOf, updateItem } from "../src/pool/store.ts";
import { createPoolWatch, type PoolWatchDeps } from "../src/server/poolwatch.ts";
import { createProcs } from "../src/server/procs.ts";
import { procsReply } from "../src/server/procsops.ts";

async function round(t: TestContext, atFirst?: (dir: string, reads: ReadonlyMap<string, number>) => void) {
	const dir = mkdtempSync(join(tmpdir(), "sb-round-")), now = 1_780_000_000_000;
	const errors: string[] = [], notices: string[] = [];
	const deps: PoolWatchDeps = {
		stateDir: dir, now: () => now, log: (event, facts) => { if (event.endsWith("-error")) errors.push(String(facts.text)); }, live: () => new Set(),
		tell: async () => false, tellHead: async () => false, tellTower: async (_, text) => { notices.push(text); return true; },
	};
	const watch = createPoolWatch(deps);
	await watch.tick([], []); // migration and hourly archive sweep are separate maintenance jobs
	for (let i = 0; i < 3; i++) postItem(dir, { project: mkdtempSync(join(tmpdir(), "sb-round-project-")), task: { subject: `check ${i}` }, now, by: "boss" });
	const reads = new Map<string, number>();
	for (const { key, project } of readPools(dir)) {
		const store = storeOf(project), get = store.get.bind(store), list = store.list.bind(store);
		const note = () => {
			if (!reads.size) atFirst?.(dir, reads);
			reads.set(key, (reads.get(key) ?? 0) + 1);
		};
		t.mock.method(store, "get", (...args: Parameters<typeof get>) => { note(); return get(...args); });
		t.mock.method(store, "list", (...args: Parameters<typeof list>) => { note(); return list(...args); });
	}
	await watch.tick([], []);
	assert.deepEqual(errors, []);
	assert.equal(notices.length, 3);
	return reads;
}

test("a minute reads each unchanged record once across waits, dispatch, leases, repairs, links and offers", async t => {
	assert.deepEqual([...(await round(t)).values()], [1, 1, 1]);
});

test("a ready control request gets its answer between projects, not at the end of the scan", async t => {
	let answered = false, when = 0;
	const reads = await round(t, (dir, seen) => {
		const registry = createProcs({ dir, now: Date.now, log: () => {} });
		setImmediate(async () => {
			const reply = await procsReply(registry, { cmd: "procs-list" });
			answered = reply?.ok === true;
			when = seen.size;
		});
	});
	assert.ok(answered);
	assert.equal(when, 1, "only the first project has been read");
	assert.equal(reads.size, 3);
});

test("a new claim made during a held-item notice is not offered from an earlier snapshot", async () => {
	const dir = mkdtempSync(join(tmpdir(), "sb-round-")), now = 1_780_000_000_000, project = mkdtempSync(join(tmpdir(), "sb-project-"));
	const held = postItem(dir, { project, task: { subject: "held" }, every: 300_000, now, by: "boss" });
	const fresh = postItem(dir, { project, task: { subject: "fresh" }, now, by: "boss" });
	const key = readPools(dir)[0]!.key, notices: string[] = [];
	updateItem(dir, key, held.id, undefined, it => ({ ...it, held: { at: now } }));
	const watch = createPoolWatch({ stateDir: dir, now: () => now, log: () => {}, live: () => new Set(), tell: async () => false, tellHead: async () => false,
		tellTower: async (_, _text, id) => {
			notices.push(id);
			if (id.startsWith("pool_held:")) assert.ok("n" in claimItem(dir, key, fresh.id, { by: "main", now }));
			return true;
		},
	});
	await watch.tick([], []);
	assert.ok(notices.includes(`pool_held:${held.id}:${now}`));
	assert.ok(!notices.some(id => id.includes(fresh.id)), "the claim made during delivery is visible before offers");
});
