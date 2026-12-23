import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { type MainCap, writeCap } from "../src/capacity.ts";
import { markHandedOver, markWrapped } from "../src/roles.ts";
import { startCap } from "../src/server/capops.ts";
import { Factory, MIN, confirm, wrap } from "./factory-world.ts";
import { until } from "./fakes.ts";

let w: Factory;
beforeEach(() => { w = new Factory(); });
afterEach(() => w.stopAll());
const cap = (session: string, p: Partial<MainCap> = {}) => writeCap(join(w.stateDir, "capacity"), { session, v: 1, updated: w.now, doing: [], ready: [], open: 0, todos: [], ...p });
const lines: string[] = [];
async function tick(delivery: "delivered" | false = "delivered") {
	let done = false;
	const stop = startCap({ stateDir: w.stateDir, now: () => w.now, log: () => {}, run: w.herdr.runFor("wA:p1"), sessions: async () => await w.broker.sessionList() as never, towers: () => undefined, unattended: () => false, monitorPanes: () => new Set(), watches: () => [], allies: () => [],
		tellSession: async (id, line) => { if (id === "lead" && line.includes("wrap")) lines.push(line); return delivery; }, over: { pool: async () => { done = true; } } });
	try { await until(() => done, "capacity tick"); } finally { stop?.(); }
}
test("server batches entries, forgets exits, and does not repeat a list across restart", async () => {
	lines.length = 0;
	const { main } = await w.pair();
	const old = await w.tab("old", 3), late = await w.tab("late", 4);
	await w.tab("other", 5, "coordinator", [], "other"); await w.tab("integ", 6, "integrator");
	cap(main.id); cap("other"); cap("integ"); cap(late.id, { open: 1, todos: [{ id: 1, subject: "ready" }] });
	w.now += 29 * MIN; await tick(); assert.equal(lines.length, 0);
	w.now += MIN; await tick(); assert.equal(lines.length, 1);
	assert.match(lines[0]!, /done:.*main/); assert.doesNotMatch(lines[0]!, /other \(|integ \(|late \(/);
	markHandedOver(w.stateDir, old.file!, { at: w.now, to: main.id });
	cap(main.id, { open: 1, todos: [{ id: 1, subject: "waiting", until: w.now + 50 * MIN }] });
	await tick(); w.now += 29 * MIN; await tick(); assert.equal(lines.length, 1);
	w.now += MIN; await tick(); assert.equal(lines.length, 2);
	assert.match(lines[1]!, /waiting:.*main/); assert.match(lines[1]!, /left open:.*old/);
	w.now += 30 * MIN; await tick(); assert.equal(lines.length, 2);
	markWrapped(w.stateDir, late.file!, w.now); await tick();
	assert.equal(lines.length, 3); assert.match(lines[2]!, /left open:.*late/); assert.doesNotMatch(lines[2]!, /waiting:.*main/);
	markWrapped(w.stateDir, late.file!, undefined); await tick();
	cap(main.id, { updated: w.now - 35 * MIN }); w.now += 30 * MIN; await tick();
	assert.equal(lines.length, 4); assert.doesNotMatch(lines[3]!, /left open:.*late/);
});
test("a failed send retries; a throttled entry that resumes work drops out before delivery", async () => {
	lines.length = 0;
	const { main } = await w.pair();
	const next = await w.tab("next", 3), busy = await w.tab("busy", 4);
	cap(main.id); cap(next.id); cap(busy.id);
	next.status = busy.status = "busy";
	w.now += 30 * MIN;
	await tick(false); await tick();
	assert.equal(lines.length, 2); assert.equal(lines[0], lines[1]);
	assert.doesNotMatch(lines[0]!, /\(busy\)|\(next\)/);
	busy.status = "idle"; await tick();
	busy.status = "busy"; next.status = "idle"; await tick();
	w.now += 30 * MIN; await tick();
	assert.equal(lines.length, 3); assert.match(lines[2]!, /\+"next"/); assert.doesNotMatch(lines[2]!, /\(busy\)/);
});
test("a chat is left out until it takes up work", async () => {
	lines.length = 0;
	await w.pair();
	const chat = await w.tab("chat", 3, "chat");
	await chat.fire("turn_start"); await chat.fire("turn_end");
	w.now += 31 * MIN; await tick(); assert.equal(lines.length, 0);
	await chat.fire("tool_result", { toolName: "call_tower", input: {} });
	await chat.fire("turn_end");
	w.now += 31 * MIN; await tick(); assert.match(lines[0]!, /done:.*chat/);
});
test("the boss's refusal survives an empty turn and ends only on work", async () => {
	lines.length = 0;
	const { main } = await w.pair(); cap(main.id);
	const result = wrap(main); await until(() => !!confirm(main).length, "confirm"); confirm(main)[0]!.settle(false); await result;
	w.now += 31 * MIN; await tick(); assert.equal(lines.length, 0);
	await main.fire("agent_start"); await main.fire("agent_settled"); w.now += 31 * MIN; await tick();
	assert.equal(lines.length, 0);
	await main.fire("tool_execution_start", { toolName: "read" }); await tick();
	assert.equal(lines.length, 1);
});
