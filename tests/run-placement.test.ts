import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { createKids } from "../src/server/runkids.ts";
import { createRuns } from "../src/server/runs.ts";
import type { ServiceRef } from "../src/server/runtypes.ts";
import { readRun, type RunRecord, writeRun } from "../src/server/towerrunstore.ts";
import { fakeClock } from "./fake-clock.ts";
import { ServerWorld, until } from "./server-world.ts";
import { FakeAlly } from "./tower-world.ts";

const ws = "wA", id = "abc", pane = "wA:p1", split = "wA:p2";

// Observe the real wake, split and first durable child record. Hold the launch cwd until stop: no process starts.
function rig(t: TestContext, ...settings: boolean[]) {
	const world = new ServerWorld(), { slot } = world, ally = new FakeAlly(), clock = fakeClock();
	const service = { workspace: ws, pane, tab: "wA:t1", label: "A", name: "tower", id: ally.identity, seq: 0, created: new Date(clock.now()).toISOString() };
	const calls: string[] = [], cwd = Promise.withResolvers<string>(), state = { viewer: true, enabled: true };
	const row = (key = id) => readRun(slot, ws, key);
	const ref: ServiceRef = {
		workspace: ws, record: () => service, live() { calls.push("live"); return true; },
		viewer() { calls.push(this === ref ? "viewer" : "unbound viewer"); return state.viewer; },
		seat(why) { calls.push(this === ref ? `seat:${why}` : "unbound seat"); },
		async proven() { calls.push("proof"); return true; },
		async cwd() { if (!row()?.headless) return world.root; calls.push("child"); return cwd.promise; },
		towerKey: async () => undefined, yieldPane: async () => { calls.push("yield"); }, freed: () => {},
		brief: async () => ({ text: "brief", digestKeys: [] }), clearDigest: async () => {}, allyBrief: async () => ({ text: "ally" }), allyLine: item => item.text,
	};
	const log = world.ctx().log, kids = createKids({ log, now: clock.now, port: {
		on() { calls.push("setting"); return settings.shift() ?? false; },
		env: {}, dir: () => world.root, pi: () => assert.fail("unexpected child"),
	} });
	const runs = createRuns({
		slot, ally, kids, log, now: clock.now, sleep: clock.sleep, newId: () => id, enabled: () => state.enabled, model: () => undefined,
		max() { calls.push("slot"); return 1; }, timers: { wake: 1, watch: 60_000 }, settings: async () => { calls.push("settings check"); },
		run: async () => JSON.stringify({ result: { panes: [{ pane_id: split, terminal_id: "term" }] } }), startPi: async () => assert.fail("unexpected pane start"),
	}, { splitPane: async lead => { calls.push(`split:${lead}`); return split; }, closePane: async () => { calls.push("close"); } });
	t.after(async () => { await runs.stop(); cwd.resolve(world.root); await world.close(); });
	const wake = (kind: "run" | "ally") => {
		runs.attach(ref);
		if (kind === "run") runs.boss(ws, "wake");
		else { ally.add("m1", "a".repeat(26), "wake"); runs.pokeAllies(service.id); }
		return until(() => calls.some(c => c.startsWith("seat:") || c === "child"), "a seat request or the first child record");
	};
	return { runs, service, calls, state, ref, slot, row, wake };
}

for (const kind of ["run", "ally"] as const) {
	for (const headless of [false, true]) test(`${kind}: restore the missing ${headless ? "viewer" : "pane"} before reserving a slot`, async t => {
		const r = rig(t, headless);
		r.service.pane = "";
		await r.wake(kind);
		assert.deepEqual(r.calls, ["live", "setting", ...(headless ? ["viewer"] : []), `seat:${kind}`]);
		assert.equal(r.runs.running(), 0);
	});

	test(`${kind}: no viewer requested; reread the setting after settings and proof, not after committing to a child`, async t => {
		const r = rig(t, true, false, true);
		r.service.pane = "";
		r.state.viewer = false;
		await r.wake(kind);
		assert.deepEqual(r.calls, ["live", "setting", "viewer", "slot", "settings check", "setting", "proof", "setting", "child"]);
		assert.equal(r.row()?.pane, "");
		assert.equal(r.runs.isHeadless(id), true);
	});

	test(`${kind}: a viewer already exists; the child outlives a terminal restart but drains on server restart`, async t => {
		const r = rig(t, true, true, true, false);
		await r.wake(kind);
		assert.deepEqual(r.calls, ["live", "slot", "settings check", "setting", "setting", "child"]);
		assert.equal(r.row()?.pane, kind === "run" ? pane : "");
		assert.equal(r.runs.view(ws)?.viewer, true);
		assert.equal(r.runs.headless(), false, "configuration changed after launch");
		r.runs.takeoverBegin();
		await r.runs.takeoverEnd();
		assert.equal(r.runs.isHeadless(id), true);
		assert.equal(await r.runs.drain(0), 1);
		assert.equal(r.row()?.outcome, "quit");
	});
}

test("an ally not committed to a child reads the setting again after the split", async t => {
	const r = rig(t, false, false, true);
	await r.wake("ally");
	assert.deepEqual(r.calls, ["live", "slot", "settings check", "setting", "proof", "setting", `split:${pane}`, "setting", "child"]);
	assert.equal(r.row()?.pane, split);
});

test("server attach quits marked and old tabless children; only a local pane is remembered on terminal restart", async t => {
	const r = rig(t);
	r.state.enabled = false;
	const local: RunRecord = { id, workspace: ws, kind: "local", pane, agent: "tower", startedAt: r.service.created, events: [] };
	writeRun(r.slot, local);
	const ally = (key: string, over: Partial<RunRecord>) => writeRun(r.slot, { ...local, kind: "ally", id: key, device: key, pane: "", ...over });
	ally("old", {});
	ally("child", { headless: true, pane: "viewer", pid: 42, claimed: true });
	ally("zero", { pid: 0 });
	ally("claimed", { claimed: true });
	ally("split", { pane: split });
	const svc = r.runs.attach(r.ref);
	for (const key of ["old", "child"]) assert.equal(r.row(key)?.outcome, "quit", key);
	assert.deepEqual([...svc.allies.keys()].sort(), ["claimed", "split", "zero"]);
	assert.equal(r.runs.running(), 4);
	assert.equal(await r.runs.drain(0), 0, "a server restart leaves pane runs for reconnect");
	r.runs.takeoverBegin();
	await r.runs.takeoverEnd();
	for (const key of [id, "zero", "claimed", "split"]) assert.equal(r.row(key)?.outcome, "herdr-restart", key);
	assert.equal((await r.runs.paneRole({ pane, pid: 17 })).role, "quit");
	r.service.pane = split;
	assert.equal((await r.runs.paneRole({ pane: split, pid: 17 })).role, "none");
	assert.deepEqual(r.calls, []);
});

test("run placement decisions belong to the coordination domain, not the server orchestration", () => {
	const source = (file: string) => readFileSync(new URL(`../src/${file}.ts`, import.meta.url), "utf8");
	const start = source("server/runstart"), runs = source("server/runs");
	const embedded = [
		...start.matchAll(/!svc\.ref\.record\(\)\.pane\s*&&|active\.headless\s*\|\|\s*headlessOn\(\)/g),
		...runs.matchAll(/rec\.headless\s*\|\||!a\.headless\) restored\.set|!a\.headless\) await finish\(a, "herdr-restart"|!a\.ended && a\.headless\)/g),
	];
	assert.deepEqual(embedded.map(m => m[0]), [], "placement rules still embedded in the server");
	for (const text of [start, runs]) assert.match(text, /from "\.\.\/coordination\/domain\/run-placement\.ts"/);
	assert.doesNotMatch(source("coordination/domain/run-placement"), /\bimport\b|\bprocess\.|\bglobalThis\./);
});
