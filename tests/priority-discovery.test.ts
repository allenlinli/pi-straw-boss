import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { capDir, readCaps } from "../src/capacity.ts";
import { createQueue, createQueueWatch, queueDir, type QueueLook } from "../src/capqueue.ts";
import { createReservations } from "../src/capres.ts";
import { admittedExports } from "../src/host/jobenv.ts";
import { createWorkerCap } from "../src/workercap.ts";
import { World } from "./fakes.ts";
import { attachLedger } from "./ledger-fake.ts";

interface View {
	running: string[] | null;
	todos: { id: number; item: string; own: string; effective: string; launch: string; blockers: number[] }[];
	tickets: { id: string; queuedAt: number; name: string; queued: string; state: string; verified: boolean }[];
}
async function main(t: TestContext) {
	const w = new World(); t.after(() => w.stopAll());
	let time = 1_800_000_000_000;
	const now = () => time, session = "12345678-main", dir = capDir(join(w.stateDir, "board"));
	const a = w.agent({ id: session, pane: "wA:p1", tab: "wA:t1", deps: { now } }), ledger = attachLedger(a, join(w.stateDir, "moves"));
	await a.start(); await a.promote();
	const queue = createQueue(queueDir(dir), now), watch = createQueueWatch(queueDir(dir));
	const device = { session: () => session, now, store: createReservations(dir, now), queue, attended: () => true, budget: () => undefined, room: () => ({ pressure: "red" as const, points: 0 }) };
	const cap = createWorkerCap(device), branch = () => a.entries.map(e => ({ type: "custom", ...e }));
	const edit = async (params: Record<string, unknown>) => {
		time += 1000;
		const reply = await a.call("todo", params);
		await a.fire("tool_execution_end", { toolName: "todo", input: params, isError: reply.isError });
		return reply;
	};
	const change = (id: number, priority: string) => edit({ action: "update", id, metadata: { priority } });
	const proof = () => a.transcript.push({ type: "message", message: { role: "toolResult", toolName: "team_work", isError: false, details: { action: "pickup", ticket: { id: "web-7", priority: "Urgent" } } } });
	const created = await edit({ action: "create", tasks: [
		{ subject: "schema" }, { subject: "ui", blockedBy: [1] }, { subject: "join", blockedBy: [2], metadata: { ticket: "web-7" } }, { subject: "other" },
	] });
	assert.equal(created.isError, false, JSON.stringify(created.result.content));
	const item = (id: number) => ledger.state.tasks[id - 1]!.uid!;
	const dispatch = (name: string, key: string, call = name) => cap.admit(call, { agent: "worker", name, item: key }, branch);
	const inspect = async (name?: string) => {
		const reply = await a.tool("board_read", { only: "priority", ...(name && { name }) });
		const view = reply.details as View;
		assert.ok(Array.isArray(view.tickets) && Array.isArray(view.todos), "priority read returns the main's launches and todos");
		return { ...view, text: (reply.content[0] as { text: string }).text };
	};
	const caps = () => readCaps(dir, time, true);
	const tick = (level: QueueLook["level"] = "red", rows: QueueLook["caps"] = caps()) => watch.tick({ now: time, live: new Set([session]), level, caps: rows, log: () => {} });
	return { w, a, session, ledger, dispatch, inspect, tick, caps, change, proof, item, edit, queue, cap, branch, device, now };
}

test("one accepted update raises the same waiting ticket and its prerequisites at the next look without a dispatch", async t => {
	const { dispatch, item, change, proof, tick, queue, session } = await main(t);
	assert.ok(dispatch("schema", item(1))?.block);
	assert.ok(dispatch("join", "12345678#3")?.block);
	const original = queue.all(); assert.deepEqual(original.map(x => x.tier), ["normal", "normal"]);
	assert.equal((await change(3, "urgent")).isError, true, "without proof the guard refuses it");
	assert.deepEqual(tick().tickets, original, "a refused change did not promote either ticket");
	proof(); assert.equal((await change(3, "urgent")).isError, false);
	const look = tick();
	assert.deepEqual(look.tickets, original.map(ticket => ({ ...ticket, tier: "urgent" })), "same id, age, points and blockers; only tier changes");
	assert.deepEqual(look.notices, [], "red did not grant or start anything");
	assert.equal(tick("amber").notices[0]?.id, queue.find(session, "schema")!.id, "not its blocked dependent");
});

test("read-only inspection distinguishes ledger, launch floor and queue; one intentional urgent start takes the ticket", async t => {
	const { session, dispatch, item, change, proof, queue, inspect, cap, device, branch, a } = await main(t);
	queue.add({ session: "other", name: "another-main-private", points: 1, tier: "normal" });
	assert.ok(dispatch("schema", item(1))?.block);
	assert.ok(createWorkerCap(device, { bossTurn: () => true }).admit("floor", { agent: "worker", name: "other", item: item(4) }, branch)?.block);
	proof(); assert.equal((await change(3, "urgent")).isError, false);
	const before = queue.all(), view = await inspect();
	assert.deepEqual(await inspect(), view); assert.deepEqual(queue.all(), before);
	assert.doesNotMatch(JSON.stringify(view), /another-main-private/);
	assert.equal(view.tickets.length, 2);
	const ticket = view.tickets.find(x => x.name === "schema")!;
	assert.deepEqual([ticket.queued, ticket.state, ticket.verified, ticket.queuedAt], ["urgent", "waiting", true, queue.find(session, "schema")!.queuedAt]);
	assert.equal(view.tickets.find(x => x.name === "other")!.queued, "high");
	const byId = (id: number) => view.todos.find(x => x.id === id)!;
	assert.deepEqual([byId(1).own, byId(1).effective, byId(1).launch, byId(1).item], ["normal", "urgent", "urgent", item(1)]);
	assert.deepEqual([byId(4).effective, byId(4).launch, byId(3).blockers], ["normal", "normal", [2]]);
	assert.deepEqual((await inspect("#2")).todos.map(x => x.id), [2]);
	assert.equal(dispatch("schema", item(1)), undefined);
	assert.equal((await inspect()).tickets.find(x => x.name === "schema")!.state, "starting");
	assert.ok(dispatch("schema", item(1), "double")?.block, "one ticket must not start twice during promotion");
	cap.ran("schema"); assert.equal(queue.find(session, "schema"), undefined);
	assert.equal(dispatch("new-ui", "12345678#2"), undefined, "a new launch bound by item inherits immediately");
	assert.match(admittedExports("PI_SUBAGENT_NAME='new-ui' pi")!, /SB_TIER=urgent/);
	const rejected = await a.call("board_read", { only: "priority", scope: "remote" });
	assert.equal(rejected.isError, true); assert.doesNotMatch(JSON.stringify(rejected.result), /new-ui|schema|another-main-private/);
});

test("missing, stale, partial, foreign and recycled-id facts cannot promote a ticket; a withdrawal stays withdrawn", async t => {
	const { a, queue, session, dispatch, item, change, tick, caps, ledger, inspect } = await main(t);
	assert.ok(dispatch("schema", item(1))?.block);
	const old = queue.find(session, "schema")!;
	assert.equal((await change(1, "high")).isError, false);
	const c = caps()[0]!;
	for (const rows of [[], [{ ...c, updated: old.queuedAt - 1 }], [{ ...c, todos: c.todos!.slice(1) }], [{ ...c, session: "foreign" }]]) assert.equal(tick("red", rows).tickets[0]?.tier, "normal");
	assert.equal(tick().tickets[0]?.tier, "high");
	assert.equal((await inspect()).todos.find(x => x.id === 3)?.effective, "normal", "dependents do not inherit from prerequisites");
	const tasks = structuredClone(ledger.state.tasks); tasks[0]!.uid = "t_aaaaaaaaaa";
	a.entries.push({ customType: "todo/v1", data: { v: 1, sessionId: session, tasks, nextId: 5 } }); await a.fire("turn_end");
	assert.equal(tick().tickets[0]?.tier, "normal"); assert.equal((await inspect()).tickets[0]?.verified, false);
	queue.withdraw(session, "schema"); assert.deepEqual(tick("red", [c]).tickets, []); assert.deepEqual((await inspect()).tickets, []);
});

test("a live grant keeps its timestamp across a promotion; borrowed urgency is not stored on the ticket", async t => {
	const { dispatch, item, proof, change, tick, queue, session, inspect, edit } = await main(t);
	assert.ok(dispatch("schema", item(1))?.block);
	const grant = tick("amber").tickets[0]!; assert.ok(grant.granted);
	proof(); assert.equal((await change(3, "urgent")).isError, false);
	assert.deepEqual(tick().tickets, [{ ...grant, tier: "urgent" }]);
	assert.equal((await inspect()).tickets[0]?.state, "granted");
	queue.told(grant.id, false);
	assert.equal((await edit({ action: "update", id: 3, status: "completed" })).isError, false);
	assert.deepEqual(queue.find(session, "schema"), { ...grant, granted: { ...grant.granted, untold: true } });
});

test("unbound legacy tickets and a foreign session reference cannot borrow an urgent todo's number", async t => {
	const { session, queue, change, proof, dispatch, tick, inspect } = await main(t);
	const legacy = queue.add({ session, name: "old", todo: 1, tier: "normal", points: 1 }).ticket;
	proof(); assert.equal((await change(3, "urgent")).isError, false);
	assert.deepEqual(tick().tickets, [legacy]); assert.equal((await inspect()).tickets[0]?.verified, false);
	assert.ok(dispatch("foreign", "deadbeef#1")?.block);
	assert.equal(queue.find(session, "foreign")?.todo, undefined);
});

test("priority inspection shows a matching host worker even after its ticket was taken, without exposing the run record", async t => {
	const { dispatch, item, inspect, cap, proof, change } = await main(t);
	const slots = globalThis as Record<symbol, unknown>, registry = Symbol.for("pi-subagents/runtime"), previous = slots[registry];
	t.after(() => { if (previous === undefined) delete slots[registry]; else slots[registry] = previous; });
	const runs = new Map<string, unknown>(); slots[registry] = { runningSubagents: runs };
	assert.ok(dispatch("schema", item(1))?.block);
	proof(); assert.equal((await change(3, "urgent")).isError, false);
	assert.deepEqual((await inspect()).running, []);
	assert.equal(dispatch("schema", item(1)), undefined);
	runs.set("run", { id: "run", name: "Schema", agent: "worker", sessionFile: "/private/child.jsonl", task: "private work" });
	assert.equal((await inspect()).tickets[0]?.state, "running");
	cap.ran("schema");
	const view = await inspect("#1");
	assert.deepEqual(view.tickets, []); assert.deepEqual(view.running, ["Schema"]);
	assert.doesNotMatch(JSON.stringify(view), /private|subagents_list/);
	runs.clear(); assert.deepEqual((await inspect()).running, []);
	delete slots[registry]; assert.equal((await inspect()).running, null, "no registry is not evidence that nobody is running");
});

test("prompt, board_read and load notice lead to the guarded priority API without a probe launch", async t => {
	const { a, w, dispatch, item, inspect } = await main(t);
	const prompt = (await a.run())["straw-boss"]!;
	assert.match(prompt, /metadata\.priority/); assert.match(prompt, /board_read \{only:"priority"\}/);
	assert.match(JSON.stringify(a.tools.get("board_read")!.parameters), /priority/);
	const reason = dispatch("schema", item(1))!.reason;
	assert.match(reason, /board_read \{only:"priority"\}/); assert.match(reason, /metadata\.priority/);
	const { text } = await inspect();
	assert.doesNotMatch(`${reason}\n${text}`, /subagents_list/); assert.match(reason, /running/);
	for (const term of ["todo {action:\"update\"", "metadata:{priority:", "low", "normal", "high", "urgent", "boss", "team_work", "pickup", "ttt", "show", "blockedBy", "item", "once", "same name", "running"]) assert.ok(text.includes(term), term);
	const member = w.agent({ id: "member", pane: "wA:p2", tab: "wA:t1" }); await member.start();
	const reply = await member.call("board_read", { only: "priority" });
	assert.equal(reply.isError, true); assert.doesNotMatch(JSON.stringify(reply.result), /schema|t_[a-z2-7]{10}/);
});
