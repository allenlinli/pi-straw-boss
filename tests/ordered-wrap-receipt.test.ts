import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AUTO_FILE, seal } from "../src/autostate.ts";
import { storeOf } from "../src/pool/store.ts";
import { until, World } from "./fakes.ts";
import { attachLedger, type Task } from "./ledger-fake.ts";
import { repos } from "./topic-fixture.ts";

interface Ranked extends Task { order?: number }
interface Receipt { kind: string; moveId: string; from: string; to: string; tasks: Ranked[] }
const original: Ranked[] = [
	{ id: 1, uid: "t_aaaaaaaaaa", subject: "First", status: "pending", order: 3, metadata: { order: 42 } },
	{ id: 2, uid: "t_bbbbbbbbbb", subject: "Inserted", status: "in_progress", order: 1 },
	{ id: 3, uid: "t_cccccccccc", subject: "Unranked", status: "pending" },
];
const omitRanks = (file: Receipt) => { for (const task of file.tasks) delete task.order; };

async function rig(t: TestContext) {
	const world = new World(), project = repos().sb, store = storeOf(project);
	t.after(async () => { await world.stopAll(); });
	await world.tower("tower-wA", "wA:t9", "wA:p9").start();
	const a = world.agent({ id: "abcd1234-main", pane: "wA:p1", tab: "wA:t1", ui: true });
	a.cwd = project; a.file = join(world.stateDir, `date_${a.id}.jsonl`);
	const ledger = attachLedger(a, join(world.stateDir, "moves"));
	let publish = (_file: Receipt) => {};
	a.on("todo:move-capable", raw => Object.assign(raw as object, { out: true }));
	a.on("todo:move", raw => {
		const req = raw as { ids: number[]; to: string; expected: Task[]; out?: Promise<unknown> };
		req.out = (async () => {
			assert.deepEqual(req.expected, ledger.state.tasks);
			const result = await a.tool("todo", { action: "move", ids: req.ids, to: req.to });
			const { movePath } = result.details as { movePath: string };
			const file = JSON.parse(readFileSync(movePath, "utf8")) as Receipt;
			publish(file); writeFileSync(movePath, JSON.stringify(file));
			return { ok: true, movePath };
		})();
	});
	await a.start(); await a.promote();
	Object.assign(ledger.state, { tasks: structuredClone(original), nextId: 4 });
	a.entries.push({ customType: "todo/v1", data: { v: 1, sessionId: a.id, tasks: structuredClone(original), nextId: 4 } });
	writeFileSync(join(world.stateDir, AUTO_FILE), JSON.stringify(seal({ v: 1, rev: 1, on: true, since: new Date().toISOString(), by: { via: "pi", name: "test" } })));
	const save = (edit: typeof publish) => { publish = edit; return a.tool("boss_wrap", { mode: "save", summary: "Ordered" }); };
	const reports = () => world.broker.delivered.filter(d => d.from === a.id && d.message.includes("wrapped up"));
	const verify = async () => {
		assert.equal(reports().length, 1); assert.match(reports()[0]!.message, /3 unfinished/);
		assert.equal(ledger.changes.filter(c => c.op === "move").length, 1);
		assert.deepEqual(ledger.state.tasks.map(({ moved, ...task }) => ({ ...task, status: moved!.status })), original);
		assert.deepEqual(store.list().records.sort((x, y) => x.alias.localeCompare(y.alias)).map(row => row.ext?.sb?.backlog),
			original.map(task => ({ v: 1, project, session: a.id, task })));
		await until(() => world.gone.has(a.id), "ordered save");
	};
	return { a, ledger, store, save, reports, verify };
}

for (const format of ["original", "without ranks"]) test(`ordered save accepts the whole batch ${format}`, async t => {
	const w = await rig(t);
	await w.save(format === "original" ? () => {} : omitRanks);
	await w.verify();
});

test("refuse altered receipts after commit; recover with no ranks and no second move or archive", async t => {
	const w = await rig(t);
	await assert.rejects(w.save(file => { delete file.tasks[0]!.order; }), /ledger move receipt missing or changed/);
	const moved = structuredClone(w.ledger.state.tasks), rows = w.store.list().records;
	assert.equal(rows.length, 3); assert.ok(moved.every(task => task.status === "deleted" && task.moved));
	const corruptions: Record<string, (file: Receipt) => void> = {
		wrong: f => { f.tasks[0]!.order = 4; },
		added: f => { f.tasks[2]!.order = 2; },
		swapped: f => { f.tasks[0]!.order = 1; f.tasks[1]!.order = 3; },
		nested: f => { omitRanks(f); delete f.tasks[0]!.metadata!.order; },
		changed: f => { omitRanks(f); f.tasks[1]!.subject = "Edited"; },
		reordered: f => { omitRanks(f); f.tasks.reverse(); },
		incomplete: f => { omitRanks(f); f.tasks.pop(); },
		moveId: f => { omitRanks(f); f.moveId = "wrong"; },
		from: f => { omitRanks(f); f.from = "wrong"; },
		to: f => { omitRanks(f); f.to = "wrong"; },
		kind: f => { omitRanks(f); f.kind = "wrong"; },
	};
	for (const [name, edit] of Object.entries(corruptions)) {
		await assert.rejects(w.save(edit), /ledger move receipt missing or changed/, name);
		assert.deepEqual(w.reports(), []); assert.equal(w.a.stopped, false);
	}
	await w.save(omitRanks); await w.verify();
	assert.deepEqual(w.ledger.state.tasks, moved); assert.deepEqual(w.store.list().records, rows);
});

test("omitted receipt ranks do not excuse a changed source tombstone", async t => {
	const w = await rig(t);
	await assert.rejects(w.save(file => {
		omitRanks(file);
		const source = w.a.entries.at(-1)!.data as { tasks: Ranked[] };
		delete source.tasks[0]!.order;
	}), /ledger did not confirm the exact backlog move/);
	assert.deepEqual(w.reports(), []); assert.equal(w.a.stopped, false);
});
