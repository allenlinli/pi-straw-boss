import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { listRetrying, LIST_RETRY_MS } from "../src/pane-warnings.ts";
import { createReach } from "../src/reach.ts";
import type { Kit } from "../src/state.ts";
import { World } from "./fakes.ts";

// B7: pi-intercom's channel throws "List sessions timeout" after 5 s and "Intercom is not connected" while it reconnects; every read of the session list (call_tower's tower lookup and its post, the election, presence) went
// straight to call_tower's caller. call_tower's reads of the list (reach.ts `live`, `read`) go through one helper: those two errors, and only those, are tried again at 0.5, 1.5 and 3 s.

let world = new World();
afterEach(async () => {
	await world.stopAll();
	world = new World();
});

test("call_tower reaches the tower through a list that timed out once and was not connected once", async () => {
	await world.tower("tower-wA", "wA:t9", "wA:p9").start();
	const a = world.agent({ id: "main-1", pane: "wA:p1", tab: "wA:t1" });
	await a.start();
	await a.promote();
	world.broker.listErrors.push("List sessions timeout", "Intercom is not connected");
	await a.tool("call_tower", { message: "shipped MP-1", why: "milestone" });
	assert.deepEqual(world.broker.listErrors, []);
	assert.ok(world.broker.delivered.some((d) => d.to === "tower-wA" && d.message.includes("shipped MP-1")));
});

test("the retry: three retries at 0.5, 1.5 and 3 s on exactly those two errors; any other error and a fourth failure reach the caller", async () => {
	assert.deepEqual(LIST_RETRY_MS, [500, 1500, 3000]);
	const slept: number[] = [];
	const errors: string[] = [];
	const channel = { calls: 0, async listSessions() { this.calls++; const e = errors.shift(); if (e) throw new Error(e); return [{ id: "x" }]; } };
	const wrapped = { listSessions: () => listRetrying(channel, async (ms) => void slept.push(ms)) };
	errors.push("List sessions timeout", "Intercom is not connected", "List sessions timeout");
	assert.deepEqual(await wrapped.listSessions(), [{ id: "x" }]);
	assert.deepEqual(slept, [500, 1500, 3000]);
	errors.push("List sessions timeout", "List sessions timeout", "List sessions timeout", "List sessions timeout");
	await assert.rejects(wrapped.listSessions(), /List sessions timeout/);
	errors.length = 0;
	errors.push("broker refused");
	const before = channel.calls;
	await assert.rejects(wrapped.listSessions(), /broker refused/);
	assert.equal(channel.calls - before, 1, "no retry for another error");
});

test("RV-F002: the net read the tower intake uses (the gate, parkAll, the run tools) does not retry: a list that timed out reaches the caller at once", async () => {
	const slept: number[] = [];
	let lists = 0;
	const kit = {
		pi: { events: { on: () => () => {}, emit: () => {} } }, cfg: { run: async () => "[]", api: async () => {}, sleep: async (ms: number) => void slept.push(ms), now: () => 0 }, guiDir: "/x", me: () => "sb-tower-wa", role: () => "tower", tell: () => {},
		s: { c: { listSessions: async () => { lists++; throw new Error("List sessions timeout"); } }, at: {}, ownName: "t" },
	} as unknown as Kit;
	await assert.rejects(createReach(kit).read(), /List sessions timeout/);
	assert.deepEqual([lists, slept], [1, []]);
});
