import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { World } from "./fakes.ts";
import { repos } from "./topic-fixture.ts";
import { devicePool, postItem } from "../src/pool/store.ts";
import { createPoolWatch } from "../src/server/poolwatch.ts";

// `pool.enabled: false` in config.json (docs/specs/2026-12-02-todo-pool.md §8, Removability): no tool, no offers, no sweep, no capacity counting; claims already taken stay importable.

let world = new World();
afterEach(async () => {
	await world.stopAll();
	world = new World();
});
const off = (dir: string) => writeFileSync(join(dir, "config.json"), JSON.stringify({ pool: { enabled: false } }));

test("off: the tool is inactive and refuses; capacity counts no pool", async () => {
	const r = repos();
	off(world.stateDir);
	const m = world.agent({ id: "m1", pane: "w1:p1", tab: "w1:t1" });
	m.cwd = r.sb;
	await m.start();
	await m.promote();
	await m.run();
	assert.ok(!m.active?.includes("pool"), "inactive");
	const refused = await m.call("pool", { action: "post", task: { subject: "x" } });
	assert.equal(refused.isError, true);
	assert.match(refused.result.content.map((c) => c.text).join(""), /pool\.enabled/);
	postItem(world.stateDir, { project: r.sb, task: { subject: "y" }, by: "boss", now: Date.now() });
	assert.equal(devicePool(world.stateDir), undefined, "no capacity counting");
	writeFileSync(join(world.stateDir, "config.json"), "{}");
	assert.equal(devicePool(world.stateDir)!.length, 1, "on by default");
});

test("off: the server's look offers nothing and sweeps nothing", async () => {
	const dir = mkdtempSync(join(tmpdir(), "sb-pool-off-")), r = repos(), moves = mkdtempSync(join(tmpdir(), "sb-pool-off-m-"));
	off(dir);
	postItem(dir, { project: r.sb, task: { subject: "y" }, by: "boss", now: Date.now() });
	writeFileSync(join(moves, "a.json"), JSON.stringify({ kind: "todo/move-v1", moveId: "a", from: "s1", to: "pool", tasks: [{ id: 1, subject: "z", status: "pending" }] }));
	const told: string[] = [];
	const watch = createPoolWatch({ stateDir: dir, now: () => Date.now() + 3_600_000, log: () => {}, tell: async (to) => (told.push(to), true), tellTower: async (_w, t) => (told.push(t), true), tellHead: async () => true, live: () => new Set(["m1"]), cwdOf: () => r.sb, ledgerMoves: moves });
	await watch.tick([{ session: "m1", name: "m1", workspace: "w1", role: "main", state: "idle", workers: [], paneStatus: "idle" }], [{ v: 1, session: "m1", updated: 0, doing: [], ready: [], open: 0 }]);
	assert.deepEqual(told, []);
	assert.equal(devicePool(dir), undefined);
});

test("F018 off: the main prompt says nothing of the pool, and a move to pool is refused and tombstones nothing", async () => {
	const { attachLedger } = await import("./ledger-fake.ts");
	const r = repos();
	off(world.stateDir);
	const m = world.agent({ id: "m18", pane: "w18:p1", tab: "w18:t1" });
	m.cwd = r.sb;
	const ledger = attachLedger(m, mkdtempSync(join(tmpdir(), "sb-pool-off18-")));
	await m.start();
	await m.promote();
	const sections = JSON.stringify(await m.run());
	assert.doesNotMatch(sections, /pool post/);
	await m.call("todo", { action: "create", tasks: [{ subject: "w" }] });
	const mv = await m.call("todo", { action: "move", ids: [1], to: "pool" });
	assert.equal(mv.isError, true);
	assert.equal(ledger.state.tasks[0]!.status, "pending");
});

test("F018 on: the main prompt names the pool", async () => {
	const m = world.agent({ id: "m18b", pane: "w19:p1", tab: "w19:t1" });
	await m.start();
	await m.promote();
	assert.match(JSON.stringify(await m.run()), /pool post/);
});
