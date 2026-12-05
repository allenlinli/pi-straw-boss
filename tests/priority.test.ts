import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeCarry } from "../src/carry.ts";
import { createFork, forksDir } from "../src/fork.ts";
import { writeCloseout, closeoutPath } from "../src/closeout.ts";
import { postItem, poolKey, claimItem } from "../src/pool/store.ts";
import { test } from "node:test";
import { compareRank, orderKey, type OrderItem, type Edge, type Tier } from "../src/priority.ts";
import * as ledger from "../src/todoledger.ts";
import { World } from "./fakes.ts";

const min = 60_000;
const item = (id: string, tier: Tier, minute: number): OrderItem => ({ id, tier, queuedAt: minute * min });
const rows = (items: OrderItem[], edges: Edge[] = [], step = 60) => [...orderKey(items, edges, step).ranks.values()].sort(compareRank);
const ids = (items: OrderItem[], edges: Edge[] = [], step = 60) => rows(items, edges, step).map(r => r.id);

test("orderKey: fixed deadline, ties by queue time then id, urgent first at either aging step", () => {
	for (const [step, input, want] of [
		[60, [item("later", "high", 59), item("older", "normal", 0)], ["later", "older"]],
		[60, [item("later", "high", 60), item("older", "normal", 0)], ["older", "later"]],
		[60, [item("later", "high", 120), item("older", "low", 0)], ["older", "later"]],
		[10, [item("later", "high", 19), item("older", "low", 0)], ["later", "older"]],
		[10, [item("later", "high", 20), item("older", "low", 0)], ["older", "later"]],
		[10, [item("b", "normal", 0), item("a", "normal", 0), item("u", "urgent", 500)], ["u", "a", "b"]],
	] satisfies [number, OrderItem[], string[]][]) assert.deepEqual(ids(input, [], step), want);
});

test("a prerequisite takes its dependent's place, transitively, and gives it back without restarting its wait", () => {
	const base = [item("web", "normal", 0), item("prepare", "low", 10), item("build", "low", 20)];
	for (const tier of ["high", "urgent"] as const) {
		const edges: Edge[] = [["ship", "build"], ["build", "prepare"]];
		const ranked = rows([...base, item("ship", tier, 30)], edges);
		assert.deepEqual(ranked.map(r => [r.id, r.blocked, r.tier]), [["prepare", false, tier], ["build", true, tier], ["ship", true, tier], ["web", false, "normal"]]);
		assert.deepEqual(ids(base, edges), ["web", "prepare", "build"]);
	}
	const old = rows([item("api", "low", 0), item("web", "high", 180)], [["web", "api"]]);
	assert.equal(old[0]!.key.due, -60 * min, "an older prerequisite keeps its better own deadline");
	assert.equal(old[0]!.tier, "high", "its commands still inherit the dependent's tier");
	assert.equal(rows([{ id: "api", queuedAt: 0 }])[0]!.key.due, -120 * min, "no tier means normal");
});

test("cycle: report one oldest cut, members retain own order; an external blocker still holds the cut", () => {
	const items = [item("young", "high", 5), item("old", "normal", 0), item("api", "low", 50)];
	const loop: Edge[] = [["young", "old"], ["old", "young"]];
	assert.deepEqual(orderKey(items, loop, 60).cycles, ["old"]);
	assert.deepEqual(rows(items, loop).filter(r => r.id !== "api").map(r => [r.id, r.blocked]), [["young", true], ["old", false]]);
	assert.deepEqual(rows(items, [...loop, ["young", "api"]]).filter(r => !r.blocked).map(r => r.id), ["api"]);
	assert.equal(rows(items, [["young", "not-queued"]]).find(r => r.id === "young")!.blocked, true);
});

// Repeatable DAGs with fan-in and fan-out. Edges point from each dependent to an earlier item.
function graphs(check: (items: OrderItem[], edges: Edge[], pick: (n: number) => number) => void) {
	let state = 17;
	const pick = (n: number) => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32 * n) | 0;
	for (let run = 0; run < 150; run++) {
		const items = Array.from({ length: 5 + pick(22) }, (_, i) => item(`${i}`, (["high", "normal", "urgent", "low"] as const)[pick(4)]!, pick(160)));
		const edges: Edge[] = [];
		for (let d = 1; d < items.length; d++) for (let p = 0; p < d; p++) if (!pick(5)) edges.push([`${d}`, `${p}`]);
		check(items.reverse(), edges, pick);
	}
}

test("property: an insert or a tier change preserves the relative order outside its prerequisite chain", () => graphs((items, edges, pick) => {
	const before = ids(items, edges), changed = items[pick(items.length)]!;
	for (const insert of [false, true]) {
		const id = insert ? "new" : changed.id, e: Edge[] = insert ? [...edges, [id, changed.id]] : edges;
		const next = insert ? [...items, item(id, "urgent", 60)] : items.map(i => i !== changed ? i : { ...i, tier: i.tier === "urgent" ? "low" as const : "urgent" as const });
		const ancestors = new Set([id]);
		for (const d of [id, ...items.map(i => i.id)]) if (ancestors.has(d)) for (const [child, p] of e) if (child === d) ancestors.add(p);
		assert.deepEqual(ids(next, e).filter(x => !ancestors.has(x)), before.filter(x => !ancestors.has(x)));
	}
}));

test("property: only unblocked work is eligible; each prerequisite key is no later than its dependent's", () => graphs((items, edges) => {
	const ranks = rows(items, edges), ready = ranks.filter(r => !r.blocked).map(r => r.id);
	assert.deepEqual(ready.toSorted(), items.filter(i => !edges.some(([d]) => d === i.id)).map(i => i.id).toSorted());
	for (const [d, p] of edges) {
		const parent = ranks.find(r => r.id === p)!, child = ranks.find(r => r.id === d)!;
		assert.ok(parent.key.due < child.key.due || (parent.key.due === child.key.due && (parent.key.queuedAt < child.key.queuedAt || (parent.key.queuedAt === child.key.queuedAt && parent.key.id <= child.key.id))));
		assert.ok(ranks.indexOf(parent) < ranks.indexOf(child));
	}
}));

const urgent = { id: 1, metadata: { priority: "urgent", labels: ["Urgent"], ticket: "web-7" } };
const change = (before: unknown[] = [], after: unknown[] = [urgent]) => ({ op: before.length ? "update" : "create", before, after, sessionId: "main", params: {}, cwd: "/work" });
const result = (toolName: string, details: object, isError = false) => ({ type: "message", message: { role: "toolResult", toolName, details, isError } });

test("the extension registers priority with the ledger, including when the ledger loads second", () => {
	const w = new World(), a = w.agent({ id: "main", pane: "p1" });
	const names = () => a.emitted.filter(([event, data]) => event === "todo:namespace" && (data as {ns?: string}).ns === "priority").length;
	assert.equal(names(), 1);
	a.emit("todo:ready", { v: 1 }); assert.equal(names(), 2);
});

test("priority validation: only a promotion needs a boss-started turn or a matching trusted Urgent ticket", () => {
	const pi = new EventEmitter(), events = new EventEmitter(), branch: unknown[] = [];
	const ctx = { isIdle: () => true, sessionManager: { getBranch: () => branch, getSessionId: () => "main" } };
	let validate!: (v: unknown) => string | undefined, check!: (c: ReturnType<typeof change>) => string | undefined;
	events.on("todo:namespace", n => { if (n.ns === "priority") validate = n.validate; });
	events.on("todo:guard", g => { if (g.id === "sb-priority") check = g.check; });
	ledger.registerPriority(Object.assign(pi, { events }) as never);
	pi.emit("session_start", {}, ctx);
	for (const v of [undefined, "low", "normal", "high", "urgent"]) assert.equal(validate(v), undefined);
	for (const v of [1, {}, "Urgent", "fast"]) assert.ok(validate(v));
	assert.ok(check(change())); assert.equal(check(change([urgent])), undefined);
	for (const source of ["interactive", "rpc", "extension"]) {
		pi.emit("input", { source }, ctx); pi.emit("before_agent_start", { messageType: "user" }, ctx);
		assert.equal(!check(change()), source !== "extension");
		assert.ok(check({ ...change(), sessionId: "other" }));
		pi.emit("agent_settled", {}, ctx); assert.ok(check(change()));
	}
	pi.emit("input", { source: "interactive" }, { ...ctx, isIdle: () => false });
	assert.ok(check(change()), "mid-turn input does not promote the running turn");
	pi.emit("input", { source: "rpc" }, ctx);
	pi.emit("before_agent_start", { messageType: "custom" }, ctx); assert.ok(check(change()));
	for (const tool of ["team_work", "ttt"]) {
		const fields = { action: tool === "ttt" ? "show" : "pickup", ticket: "web-7", priority: 1 };
		for (const entry of [result(tool, { ...fields, ticket: "web-8" }), result("bash", fields), result(tool, fields, true), result(tool, { ...fields, priority: "Low" }), result("team_work", { ...fields, action: "handoff" })]) {
			branch.splice(0, branch.length, entry); assert.ok(check(change()));
		}
		branch.splice(0, branch.length, result(tool, fields)); assert.equal(check(change()), undefined);
		assert.ok(check(change([], [urgent, { id: 2, metadata: { priority: "urgent", ticket: "api-3" } }])), "every promotion in a batch needs proof");
		branch.push(result(tool, { ...fields, priority: "Normal" })); assert.ok(check(change()), "newer tracker reading wins");
		branch.length = 0; assert.ok(check(change()), "branch switched away from the proof");
	}
	const start = { action: "start", ticket: "web-7", todoSeed: { metadata: { ticket: "web-7", priority: "urgent" } } };
	branch.push(result("team_work", start)); assert.equal(check(change()), undefined);
	branch.push(result("team_work", { ...start, todoSeed: { metadata: { ticket: "api-3", priority: "urgent" } } })); assert.ok(check(change()));
});

async function prioritySession(child = false) {
	const w = new World(), a = w.agent({ id: "main", pane: "wA:p1", tab: "wA:t1", ...(child ? { env: { PI_SUBAGENT_ID: "child" } } : {}) });
	const submit = a.terminalEditor();
	await a.start();
	const g = a.emitted.find(([kind, data]) => kind === "todo:guard" && (data as { id: string }).id === "sb-priority")![1] as { check(c: ledger.LedgerChange): string | undefined | Promise<string | undefined> };
	const check = (params: Record<string, unknown>, after: unknown[], before: unknown[] = []) => g.check({ op: before.length ? "update" : "create", params, before, after, sessionId: a.id, cwd: w.stateDir });
	return { w, a, submit, check };
}

for (const via of ["carry-path", "carry-session", "fork", "adopt", "pool", "legacy-pool", "unrelated-path"] as const) test(`urgent import via ${via}: only the handed source and its urgent uid and ticket count`, async t => {
	const { w, check } = await prioritySession(); t.after(() => w.stopAll());
	let task = { ...urgent, subject: "verify", status: "pending", uid: "t_aaaaaaaaaa" };
	const src = "previous", to = "main", session = join(w.stateDir, `old_${src}.jsonl`), path = join(w.stateDir, "tasks.json"), at = Date.now();
	const snapshot = { v: 1, tasks: [task], nextId: 2, sessionId: src };
	writeFileSync(path, JSON.stringify(snapshot));
	writeFileSync(session, [ { type: "session", id: src }, { type: "custom", id: "good", parentId: null, customType: "todo/v1", data: snapshot }, { type: "custom", id: "other", parentId: null, customType: "todo/v1", data: { ...snapshot, tasks: [] } }, { type: "message", id: "leaf", parentId: "good" } ].map(x => JSON.stringify(x)).join("\n"));
	let params: Record<string, unknown> = { action: "import", path };
	if (via === "carry-path" || via === "carry-session") {
		writeCarry(w.stateDir, to, { from: src, fromFile: session, todosPath: path, at });
		if (via === "carry-session") params = { action: "import", session };
	} else if (via === "fork") {
		const moveId = "move-1";
		createFork(forksDir(w.stateDir), { id: to, v: 1, at, step: "opened", source: { id: src, name: "api", cwd: w.stateDir, workspace: "w" }, ids: [1], tasks: [task], why: "split", asks: 1, replies: [], topic: { name: "web", scope: "verify", repos: [] }, movePath: path, moveId });
		writeFileSync(path, JSON.stringify({ kind: "todo/move-v1", from: src, to, moveId, tasks: [task] })); params.append = true;
	} else if (via === "adopt") {
		writeCloseout(closeoutPath(w.stateDir, session), { v: 1, at, step: "closed", main: { file: session, session: src, name: "api", workspace: "w" }, role: null, lineage: [session], runs: [], taken: { how: "adopt", by: to, at } });
		params = { action: "import", session };
	} else if (via === "pool" || via === "legacy-pool") {
		const it = postItem(w.stateDir, { project: w.stateDir, task, by: `session:${src}`, now: at, ...(via === "pool" ? { priorityProof: "ledger" } : {}) });
		const got = claimItem(w.stateDir, poolKey(w.stateDir).key, it.id, { by: to, now: at }); assert.ok("file" in got);
		params = { action: "import", path: got.file, append: true }; task = JSON.parse(readFileSync(got.file, "utf8")).tasks[0];
	} else writeCarry(w.stateDir, to, { from: src, todosPath: join(w.stateDir, "actual-handoff.json"), at });
	if (via === "unrelated-path" || via === "legacy-pool") return assert.ok(await check(params, [task]));
	assert.equal(await check(params, [task]), undefined);
	assert.ok(await check(params, [{ ...task, uid: "t_bbbbbbbbbb" }]));
	assert.ok(await check(params, [{ ...task, metadata: { ...task.metadata, ticket: "api-1" } }]));
	assert.ok(await check({ ...params, flow: "plan" }, [task]));
	if (via === "carry-path" || via === "fork") {
		const changed = { ...task, metadata: { priority: "urgent", ticket: "api-1" } };
		const file = JSON.parse(readFileSync(path, "utf8")); writeFileSync(path, JSON.stringify({ ...file, tasks: [changed] }));
		assert.ok(await check(params, [changed]), "rewriting an issued file does not change the original grant");
	}
});

test("child: the launch brief is not a boss turn; later only a fresh witnessed terminal submit counts", async t => {
	const { w, a, submit, check } = await prioritySession(true); t.after(() => w.stopAll());
	for (const [source, text, typed, allowed] of [["interactive", "brief", true, false], ["interactive", "retry", false, false], ["rpc", "rpc", false, false], ["interactive", "start", true, true], ["interactive", "start", false, false]] as const) {
		if (typed) submit(text);
		await a.fire("input", { source, text }); await a.fire("before_agent_start", { messageType: "user", prompt: text, systemPromptOptions: { sections: {} } });
		assert.equal(!await check({}, [urgent]), allowed, text); await a.fire("agent_settled");
	}
});

test("changing an urgent todo's ticket needs proof for the new ticket, not a prior grant", async t => {
	const { w, a, check } = await prioritySession(); t.after(() => w.stopAll());
	const changed = [{ ...urgent, metadata: { priority: "urgent", ticket: "api-1" } }];
	a.transcript.push(result("ttt", { action: "show", ticket: "web-7", priority: "Urgent" }));
	assert.ok(await check({}, changed, [urgent]));
	a.transcript.push(result("ttt", { action: "show", ticket: "api-1", priority: "Urgent" }));
	assert.equal(await check({}, changed, [urgent]), undefined);
});

test("ttt write receipts are not tracker reads", async t => {
	const { w, a, check } = await prioritySession(); t.after(() => w.stopAll());
	a.transcript.push(result("ttt", { action: "edit", ticket: "web-7", priority: "urgent" }));
	assert.ok(await check({}, [urgent]));
});
