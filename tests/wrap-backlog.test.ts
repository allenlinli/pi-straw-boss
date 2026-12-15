import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { claimable, isRefusal, shelveOp, storeDirFor } from "@weihung1017/work-store";
import { AUTO_FILE, seal } from "../src/autostate.ts";
import { openPool, postItem, readItems, storeOf } from "../src/pool/store.ts";
import { ledgerFile } from "../src/server/ledger.ts";
import { until, World } from "./fakes.ts";
import { attachLedger, type Task } from "./ledger-fake.ts";
import { repos } from "./topic-fixture.ts";

let world = new World();
const stop = async () => { await world.stopAll(); world = new World(); };
afterEach(stop);
const now = Date.parse("2031-02-03T04:05:06Z"), summary = "Sent the first batch.";
/** The work waits on the customer (docs/specs/2026-12-15-wrap-delivery.md, WD-D6): pending, and no car follows it. Its words differ from the private wait's, which never travel. */
const delivery = { state: "pending", evidence: "the customer confirms", owner: "customer", tracked: "this project's ttt backlog" };
const hold = (): Task => ({ id: 1, uid: "t_aaaaaaaaaa", subject: "Check the quote", status: "in_progress", description: "Compare the totals", metadata: { waitsOn: "Mia to confirm", next: "Recheck the tax" } });
const pair = (): Task[] => [Object.assign(hold(), { anchor: "npm test", points: 3, check: { commands: ["npm test"] }, evidence: [{ command: "npm test", result: "pass", at: new Date(now).toISOString() }] }),
	{ id: 2, uid: "t_bbbbbbbbbb", subject: "Reply", status: "pending", blockedBy: [1] }];
const text = (r: { content: { type: string; text?: string }[] }) => r.content.map(c => c.text).join("\n");
async function rig(tasks = pair(), ui = false, project = repos().sb) {
	const state = world.stateDir, clock = { now }, store = storeOf(project);
	await world.tower("tower-wA", "wA:t9", "wA:p9").start();
	const a = world.agent({ id: "abcd1234-main", pane: "wA:p1", tab: "wA:t1", ui, deps: { now: () => clock.now } });
	a.cwd = project; a.file = join(state, `date_${a.id}.jsonl`);
	const ledger = attachLedger(a, join(state, "moves"));
	const control = { refuse: "", after: () => {}, moves: 0 };
	a.on("todo:move-capable", req => { Object.assign(req as object, { out: true }); });
	a.on("todo:move", raw => {
		const req = raw as { v: number; sessionId: string; expected: Task[]; ids: number[]; to: string; out?: Promise<unknown> };
		req.out = (async () => {
			control.moves++;
			assert.equal(req.v, 1); assert.equal(req.sessionId, a.id); assert.deepEqual(req.expected, ledger.state.tasks);
			assert.match(req.to, /^backlog-/);
			if (control.refuse) return { ok: false, refusal: control.refuse };
			const result = await a.tool("todo", { action: "move", ids: req.ids, to: req.to });
			control.after();
			const { movePath, error } = result.details as { movePath?: string; error?: string };
			return movePath ? { ok: true, movePath } : { ok: false, refusal: error };
		})();
	});
	await a.start(); await a.promote();
	const reset = (list: Task[]) => {
		Object.assign(ledger.state, { tasks: structuredClone(list), nextId: list.length + 1 });
		a.entries.push({ customType: "todo/v1", data: { v: 1, sessionId: a.id, tasks: structuredClone(list), nextId: list.length + 1 } });
	};
	reset(tasks);
	const auto = () => writeFileSync(join(state, AUTO_FILE), JSON.stringify(seal({ v: 1, rev: 1, on: true, since: new Date(now).toISOString(), by: { via: "pi", name: "test" } })));
	if (!ui) auto();
	const wrap = (backlog?: string, line = summary) => a.tool("boss_wrap", { summary: line, delivery, ...(backlog !== undefined && { backlog }) });
	const preview = async () => {
		const r = await wrap("preview"), token = (r.details as { backlog?: string }).backlog;
		assert.ok(token && /^[0-9a-f]{64}$/.test(token), text(r)); return token;
	};
	return { a, auto, clock, control, ledger, project, reset, state, store, wrap, preview };
}

test("ordinary wrap refuses; preview names both destinations and the prose hold without writing, asking, flushing or closing", async () => {
	const w = await rig();
	await assert.rejects(w.wrap(), /open todos/);
	const file = ledgerFile(w.state, now), before = readFileSync(file, "utf8");
	const r = await w.wrap("preview");
	assert.match(text(r), /#1.*p_[a-z2-7]{10}.*Mia to confirm/); assert.match(text(r), /#2.*p_[a-z2-7]{10}.*#1/);
	assert.ok(text(r).includes(w.project)); assert.equal(readFileSync(file, "utf8"), before);
	assert.equal(existsSync(storeDirFor(w.project).dir), false);
	assert.deepEqual([w.a.stopped, w.a.dialogs.length, w.control.moves], [false, 0, 0]);
});

test("a bound project gets only non-claimable local backlog rows; keep whole tasks, checks, evidence, prose, deadline and remapped dependencies", async () => {
	const tasks = pair(); tasks.push({ id: 3, uid: "t_cccccccccc", status: "pending", subject: "Print", metadata: { waitsOn: "todo:abcd1234#2 todo:t_aaaaaaaaaa car:abcdef1", until: "2032-02-01" } });
	const w = await rig(tasks), key = openPool(w.state, w.project);
	w.store.init({ root: w.project }); w.store.setBinding({ source: "linear", targets: ["EX"] });
	const r = await w.wrap(await w.preview()); assert.equal((r.details as { wrapped: boolean }).wrapped, true);
	const rows = w.store.list({ reach: true }).records.sort((a, b) => a.alias.localeCompare(b.alias));
	assert.equal(rows.length, 3); assert.deepEqual(readItems(w.state, key), []);
	for (const [i, row] of rows.entries()) {
		assert.equal(row.local.state, "backlog"); assert.equal(row.remote, undefined);
		assert.equal(claimable(row, { now: Date.parse("2040-01-01"), link: () => "landed" }), false);
		assert.deepEqual(row.ext?.sb?.backlog, { v: 1, session: w.a.id, project: w.project, task: tasks[i] });
		assert.equal(w.ledger.state.tasks[i]?.moved?.status, tasks[i]?.status); assert.ok(text(r).includes(row.alias));
	}
	assert.match(rows[0]!.local.body!, /Mia to confirm/); assert.match(rows[0]!.local.body!, /Recheck the tax/);
	assert.equal(rows[0]!.local.check, "npm test"); assert.equal(rows[0]!.local.points, 3);
	assert.deepEqual(rows[1]!.local.waits, [`item:${rows[0]!.uid}`]);
	assert.deepEqual(new Set(rows[2]!.local.waits), new Set([`item:${rows[1]!.uid}`, `item:${rows[0]!.uid}`, "car:abcdef1"]));
	assert.equal(Date.parse(rows[2]!.local.until!), Date.parse("2032-02-01"));
	assert.ok(world.broker.delivered.some(d => d.message.includes(rows[0]!.alias) && !/Mia|tax|quote/.test(d.message)));
	await until(() => world.gone.has(w.a.id), "session closed");
});

test("preview blocks runnable work, a settled crossing, offered work, a live child, invalid links and missing ledger capability", async () => {
	const w = await rig();
	for (const [tasks, why] of [
		[[{ ...hold(), metadata: {} }], /#1.*ready/i],
		[[{ ...hold(), status: "completed" }, pair()[1]!], /#2.*#1.*(resolve|remove)/i],
		[[{ ...hold(), metadata: { ...hold().metadata, pool: { item: "p_abcdefghij" } } }], /pool/i],
		[[{ ...hold(), metadata: { ...hold().metadata, reach: "offered" } }], /reach|offered/i],
		[[{ ...hold(), metadata: { waitsOn: "car:bad" } }], /invalid/i],
		[[{ ...hold(), metadata: { ...hold().metadata, herdr: { id: "live", pane: "wA:p9" } } }], /still runs/i],
	] as [Task[], RegExp][]) {
		w.reset(tasks); const r = await w.wrap("preview"); assert.match(text(r), why); assert.equal((r.details as { backlog?: string }).backlog, undefined);
	}
	w.reset(pair()); w.a.bus.delete("todo:move-capable"); assert.match(text(await w.wrap("preview")), /todo:move/);
	assert.equal(w.control.moves, 0); assert.equal(w.store.info(), undefined);
});

test("stale summary, evidence and deadline during dialog invalidate approval; a no leaves the source and store untouched", async () => {
	const tasks = [hold()], w = await rig(tasks, true), token = await w.preview();
	await assert.rejects(w.wrap(token, "different"), /stale/i);
	w.reset(pair()); await assert.rejects(w.wrap(token), /stale/i);
	w.reset(tasks);
	const no = w.wrap(token); await until(() => w.a.dialogs.length === 1, "confirm");
	assert.match(String(w.a.dialogs[0]!.second), /backlog.*\n.*Mia/i); w.a.dialogs[0]!.settle(false);
	assert.deepEqual((await no).details, { wrapped: false });
	w.reset([{ ...hold(), metadata: { until: new Date(now + 1).toISOString() } }]);
	const yes = w.wrap(await w.preview()); await until(() => w.a.dialogs.length === 2, "confirm again");
	w.clock.now++; w.a.dialogs[1]!.settle(true);
	assert.match(await yes.then(text, (e: Error) => e.message), /ready|stale/i);
	assert.equal(w.control.moves, 0); assert.equal(w.store.info(), undefined); assert.equal(w.a.stopped, false);
});

test("a failed second write keeps the source, retry on restart reuses the first row and a refused ledger move never closes", async t => {
	const w = await rig(), token = await w.preview(), create = w.store.create.bind(w.store);
	let n = 0;
	const mock = t.mock.method(w.store, "create", (...args: Parameters<typeof create>) => { if (++n === 2) throw new Error("disk full"); return create(...args); });
	await assert.rejects(w.wrap(token), /disk full/); mock.mock.restore();
	assert.equal(w.control.moves, 0); assert.deepEqual(w.ledger.state.tasks, pair()); assert.equal(w.a.stopped, false);
	const [first] = w.store.list().records; assert.ok(first);
	await stop(); const next = await rig(pair(), false, w.project);
	next.control.refuse = "guard refused"; await assert.rejects(next.wrap(token), /guard refused/);
	assert.equal(next.store.list().records.length, 2); assert.equal(next.a.stopped, false);
	next.control.refuse = ""; await next.wrap(token);
	assert.equal(next.store.list().records.length, 2); assert.deepEqual(next.store.get(first.uid), first);
	await until(() => world.gone.has(next.a.id), "retried");
});

test("a changed or resumed row defeats retry, including after the move, without overwriting it or sending a milestone", async () => {
	const w = await rig(), token = await w.preview();
	w.control.after = () => {
		const [row] = w.store.list().records;
		w.store.transact(row!.uid, "ttt", r => { const out = shelveOp(r, "open", now); assert.ok(!isRefusal(out)); return out; });
	};
	for (let i = 0; i < 2; i++) await assert.rejects(w.wrap(token), /conflict|changed|resumed/i);
	assert.equal(w.store.list().records.length, 2); assert.equal(w.control.moves, 1);
	assert.ok(w.store.list().records.some(r => r.local.state === "open"));
	assert.equal(w.a.stopped, false); assert.ok(!world.broker.delivered.some(d => d.message.includes("why=milestone")));
});

test("restart after source commit verifies the same move from tombstones; a new queued message prevents close", async () => {
	const w = await rig(), token = await w.preview(); w.control.after = () => { w.a.pending = true; };
	assert.match(await w.wrap(token).then(text, (e: Error) => e.message), /queue/i); assert.equal(w.a.stopped, false);
	const moved = w.ledger.state.tasks; assert.ok(moved.every(t => t.moved));
	await stop(); const next = await rig(moved, false, w.project);
	assert.equal(await next.preview(), token); await next.wrap(token);
	assert.equal(next.control.moves, 1); assert.deepEqual(next.ledger.state.tasks, moved); assert.equal(next.store.list().records.length, 2);
	await until(() => world.gone.has(next.a.id), "recovered");
});

test("a second project's store and a changed wait cannot use an old token", async () => {
	const w = await rig(), token = await w.preview();
	w.a.cwd = repos().ttt;
	await assert.rejects(w.wrap(token), /stale/i); assert.equal(storeOf(w.a.cwd).info(), undefined);
	w.a.cwd = w.project;
	const changed = pair(); Object.assign(changed[0]!, { evidence: [] }); w.reset(changed);
	await assert.rejects(w.wrap(token), /stale/i); assert.equal(w.store.info(), undefined);
});

test("a lost success reply is recoverable; a success reply alone cannot close the source", async () => {
	const w = await rig(), token = await w.preview(), move = w.a.bus.get("todo:move")!;
	w.a.bus.set("todo:move", [raw => Object.assign(raw as object, { out: Promise.resolve({ ok: true, movePath: "no commit" }) })]);
	await assert.rejects(w.wrap(token), /ledger did not confirm/);
	assert.deepEqual(w.ledger.state.tasks, pair()); assert.equal(w.a.stopped, false);
	w.a.bus.set("todo:move", move); w.control.after = () => { throw new Error("lost reply"); };
	await assert.rejects(w.wrap(token), /lost reply/);
	assert.equal(w.store.list().records.length, 2); assert.ok(w.ledger.state.tasks.every(t => t.moved));
	w.control.after = () => {}; await w.wrap(token);
	assert.equal(w.store.list().records.length, 2); await until(() => world.gone.has(w.a.id), "confirmed");
});

test("a content conflict is not a second copy or permission to rewrite a record", async () => {
	const w = await rig(), token = await w.preview(); w.control.refuse = "stop";
	await assert.rejects(w.wrap(token), /stop/);
	const [row] = w.store.list().records;
	w.store.transact(row!.uid, "ttt", r => ({ ...r, local: { ...r.local, body: "newer notes" } }));
	await assert.rejects(w.wrap(token), /conflict/);
	assert.equal(w.store.get(row!.uid)?.local.body, "newer notes"); assert.equal(w.store.list().records.length, 2);
	assert.deepEqual(w.ledger.state.tasks, pair()); assert.equal(w.control.moves, 1);
});

test("deadlines count at the write, even when a readiness check outlasts one", async () => {
	const w = await rig([{ ...hold(), metadata: { until: new Date(now + 1).toISOString() } }]);
	const token = await w.preview();
	let calls = 0;
	Object.defineProperty(w.a, "pending", { configurable: true, get: () => { if (++calls === 2) w.clock.now++; return false; } });
	await assert.rejects(w.wrap(token), /ready|stale/i);
	assert.equal(w.store.info(), undefined); assert.equal(w.control.moves, 0);
});

test("unclaimed posts still need a person in auto; preview names the post and starts no dialog", async () => {
	const w = await rig(pair(), true); w.auto();
	const post = postItem(w.state, { project: w.project, by: `session:${w.a.id}`, now, task: { subject: "Loose end" } });
	assert.ok(text(await w.wrap("preview")).includes(post.id)); assert.equal(w.a.dialogs.length, 0);
	const result = w.wrap(await w.preview()); await until(() => w.a.dialogs.length, "pool question");
	assert.ok(String(w.a.dialogs[0]!.second).includes(post.id)); w.a.dialogs[0]!.settle(false);
	assert.deepEqual((await result).details, { wrapped: false }); assert.equal(w.store.list().records.length, 1); assert.equal(w.control.moves, 0);
});

test("WD-D6: a backlog wrap with delivery pending follows the backlog rules only: auto mode applies it with no dialog and no tower question, and the delivery line is shown and sent", async () => {
	const w = await rig(pair(), true); w.auto();
	const preview = await w.wrap("preview"), token = (preview.details as { backlog?: string }).backlog;
	assert.ok(token, text(preview));
	assert.ok(text(preview).includes("Delivery: pending — owner customer; tracked this project's ttt backlog; the customer confirms"), text(preview));
	const r = await w.wrap(token);
	assert.equal((r.details as { wrapped: boolean }).wrapped, true, text(r));
	assert.equal(w.a.dialogs.length, 0, "the boss asked for the pause: no dialog");
	assert.ok(!world.broker.delivered.some(d => d.message.includes("why=blocked")), "no tower question");
	assert.ok(world.broker.delivered.some(d => d.message.includes("why=milestone") && d.message.includes(`auto mode approving: [delivery pending: owner customer; tracked this project's ttt backlog; the customer confirms] ${summary}`)));
	await until(() => world.gone.has(w.a.id), "session closed");
});
