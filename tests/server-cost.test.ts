import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startCap } from "../src/server/capops.ts";
import { COST_EVERY_MS, createCostMeter } from "../src/server/costmeter.ts";
import { until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";

const jobs = ["gui-tick", "gui-pool", "gui-trains", "gui-load", "capacity-tick", "capacity-read", "capacity-pool", "tower-refresh", "tower-publish", "tower-revoke", "tower-workers", "tower-dead", "tower-look", "tower-stow", "tower-standing", "tower-watch"] as const;

test("the server-cost line names all periodic jobs even when five control requests outlast every one of them", async () => {
	const lines: Record<string, unknown>[] = [];
	let now = 0;
	const meter = createCostMeter({ now: () => now, log: (event, facts) => { assert.equal(event, "server-cost"); lines.push(facts); } });
	for (let i = 0; i < 5; i++) meter.run(`req:slow-${i}`, () => now += 100);
	for (const job of jobs) {
		meter.run(job, () => now++);
		await assert.rejects(meter.run(job, async () => { now += 2; throw new Error("unavailable"); }), /unavailable/);
	}
	now += COST_EVERY_MS;
	meter.tick();
	assert.equal(lines.length, 1);
	assert.equal(String(lines[0]!.top).split(", ").length, 5);
	for (const job of jobs) assert.ok(String(lines[0]!.periodic).split(", ").includes(`${job} 2x 3ms`), job);
	now += COST_EVERY_MS;
	meter.tick();
	assert.equal(lines[1]!.periodic, undefined, "an idle window does not repeat a job");
});

test("the capacity timer measures the device read and the pool watch separately within one tick", async () => {
	let now = 1_780_000_000_000;
	let afterPool = false;
	const lines: string[] = [];
	const meter = createCostMeter({ now: () => now, everyMs: 1, log: (_, facts) => lines.push(String(facts.periodic)) });
	const stop = startCap({
		meter, stateDir: mkdtempSync(join(tmpdir(), "sb-cost-")), now: () => now, log: () => {}, run: async () => '{"result":{"panes":[]}}',
		sessions: async () => [], towers: () => undefined, unattended: () => false, monitorPanes: () => new Set(), watches: () => [], allies: () => { afterPool = true; return []; }, tellSession: async () => false, over: {},
	});
	try {
		await until(() => afterPool, "the capacity tick to finish");
		now++;
		meter.tick();
		for (const job of ["capacity-tick", "capacity-read", "capacity-pool"]) assert.ok(lines.some(s => s.includes(`${job} 1x`)), job);
	} finally { stop?.(); }
});

test("the tower service reports its recurring jobs on the same meter", async t => {
	const world = new TowerWorld(), rows: string[] = [];
	t.after(() => world.close());
	world.setFlag(true);
	let now = 0;
	const meter = createCostMeter({ now: () => now, everyMs: 1, log: (_, facts) => rows.push(String(facts.periodic)) });
	const { handle } = await world.start({ gui: false, towers: { meter, refreshMs: 15, deadMs: 15, revokeMs: 15, standing: { intervalMs: 15 }, stow: { intervalMs: 15 } } });
	assert.ok(await handle.ready);
	const names = jobs.filter(name => name.startsWith("tower-") && name !== "tower-watch"); // no active run
	await until(() => {
		now++; meter.tick();
		return names.every(name => rows.some(row => row.includes(`${name} `)));
	}, `the tower jobs: ${names.join(", ")}`);
});
