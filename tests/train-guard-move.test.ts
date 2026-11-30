import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { cleanup, LEDGER_GUARD, rig, run } from "./train-guard-rig.ts";
import { CODE, SHA_A, type Json } from "./train-fixtures.ts";

// The train guard on a move (docs/specs/2026-11-30-boss-fork.md, The train guard on a move; MOVE-F005): pi-todo-ledger 0.12.0 refuses a move unless every guard declared `moves: true`, and sb's guard declared only
// `imports: true`, so every move was refused while it was loaded. It judges a move batch under its train rules and declares `moves: true`: a train never moves, a main keeps its train todos, a plain move passes; an
// append import is judged on the tasks it appends.

afterEach(cleanup);
const TRAIN_TODO = { v: 1, kind: "train", project: "acme", app: "web", train: CODE, spec: { cars: [{ tickets: ["T-15"], branch: "fix/t-15", head: SHA_A, coordinator: "sess-coord-1", departs: "next", accept: "none" }] } };
const main = (duty: string) => rig({ todo: "ledger", train: false, main: true, duty });
/** Puts tasks straight into the rig's list (as an earlier session left them), its snapshot written. */
const seed = (r: ReturnType<typeof rig>, ...tasks: Json[]) => {
	r.list.tasks.push(...tasks.map((t) => structuredClone(t)));
	r.list.nextId = Math.max(0, ...r.list.tasks.map((t) => t.id as number)) + 1;
	r.persist();
};

test("the train guard declares moves: true beside imports: true, so the ledger lets a move reach it", () => {
	assert.deepEqual(rig({ todo: "ledger" }).optIns.get(LEDGER_GUARD), { imports: true, moves: true });
});

test("a train never moves its list: a pending step is refused like a started one", async () => {
	const r = rig({ todo: "ledger" });
	assert.equal((await r.create(run(r))).ok, true);
	const moved = await r.todo({ action: "move", ids: [1], to: "sess-next" });
	assert.equal(moved.ok, false);
	assert.match(moved.reason ?? "", /^sb: a train's steps stay in the train/);
	assert.equal(r.taskOf(1).status, "pending", "nothing moved");
});

test("a main's plain move passes, as a delete of a plain todo does, and its tombstones name the destination", async () => {
	for (const duty of ["coordinator", "integrator"]) {
		const r = main(duty);
		seed(r, { id: 1, subject: "plain", status: "pending" }, { id: 2, subject: "plain too", status: "in_progress", blockedBy: [1] });
		const moved = await r.todo({ action: "move", ids: [1, 2], to: "sess-next" });
		assert.equal(moved.ok, true, `${duty}: ${moved.reason}`);
		assert.deepEqual(r.list.tasks.map((t) => [t.id, t.status, (t.moved as Json | undefined)?.to]), [[1, "deleted", "sess-next"], [2, "deleted", "sess-next"]]);
		assert.equal(r.changes.at(-1)!.op, "move");
	}
});

test("a main keeps its train todos: a move that carries one, or drops an edge of one, is refused", async () => {
	const r = main("integrator");
	seed(r, { id: 1, subject: "plain", status: "pending" }, { id: 2, subject: "train", status: "pending", blockedBy: [1], metadata: { sb: TRAIN_TODO } });
	const carried = await r.todo({ action: "move", ids: [1, 2], to: "sess-next" });
	assert.equal(carried.ok, false);
	assert.match(carried.reason ?? "", /^sb: todo #2 is a train todo \(metadata\.sb\): it stays with the integrator that holds it$/m);
	assert.match(carried.reason ?? "", /^sb: todo #1 blocks train todo #2/, "#1 stays too: the train todo that waits on it does not move");
	const dropped = await r.todo({ action: "move", ids: [1], to: "sess-next", dropBlockers: true });
	assert.equal(dropped.ok, false, "the move would drop #2's edge to #1");
	assert.match(dropped.reason ?? "", /^sb: todo #1 blocks train todo #2: it stays with the train todo that waits on it/);
	assert.deepEqual(r.list.tasks.map((t) => t.status), ["pending", "pending"], "nothing moved");
});

test("a main keeps a todo that waits on a train todo, even when the move would drop the edge", async () => {
	const r = main("integrator");
	seed(r, { id: 1, subject: "train", status: "in_progress", metadata: { sb: TRAIN_TODO } }, { id: 2, subject: "close tickets after the train", status: "pending", blockedBy: [1] });
	const moved = await r.todo({ action: "move", ids: [2], to: "sess-next", dropBlockers: true });
	assert.equal(moved.ok, false);
	assert.match(moved.reason ?? "", /^sb: todo #2 waits on train todo #1: it stays with the train todo it waits on/);
	assert.deepEqual(r.list.tasks.map((t) => [t.id, t.status, t.blockedBy]), [[1, "in_progress", undefined], [2, "pending", [1]]], "nothing moved, no edge dropped");
});

test("a mixed batch is refused whole, naming every todo the train holds, and nothing of it moves", async () => {
	const r = main("integrator");
	seed(r,
		{ id: 1, subject: "plain", status: "pending" },
		{ id: 2, subject: "train", status: "pending", blockedBy: [4], metadata: { sb: TRAIN_TODO } },
		{ id: 3, subject: "after the train", status: "pending", blockedBy: [2] },
		{ id: 4, subject: "before the train", status: "completed" },
		{ id: 5, subject: "plain too", status: "in_progress" });
	const moved = await r.todo({ action: "move", ids: [1, 3, 4, 5], to: "sess-next", dropBlockers: true });
	assert.equal(moved.ok, false);
	const lines = (moved.reason ?? "").split("\n");
	assert.match(lines[0]!, /^sb: todo #3 waits on train todo #2/);
	assert.match(lines[1]!, /^sb: todo #4 blocks train todo #2/);
	assert.match(lines.at(-1)!, /^sb: nothing moved; move the others without #3, #4/);
	assert.doesNotMatch(moved.reason ?? "", /#1\b|#5\b/, "the plain todos are not named");
	assert.deepEqual(r.list.tasks.map((t) => t.status), ["pending", "pending", "pending", "completed", "in_progress"], "nothing moved");
	assert.equal(r.list.tasks.some((t) => t.moved !== undefined), false);
	const rest = await r.todo({ action: "move", ids: [1, 5], to: "sess-next" });
	assert.equal(rest.ok, true, rest.reason ?? "");
	assert.deepEqual(r.list.tasks.map((t) => t.status), ["deleted", "pending", "pending", "completed", "deleted"]);
});

test("an append import is judged on the tasks it appends: a train refuses it, a train todo needs an integrator, and the tasks already in the list are not judged again", async () => {
	const file = (r: ReturnType<typeof rig>, ...tasks: Json[]) => {
		const path = join(r.root, "move.json");
		writeFileSync(path, JSON.stringify({ kind: "todo/move-v1", moveId: "move-1", from: "sess-old", to: "sess-pi-1", tasks }));
		return { action: "import", path, append: true };
	};
	const plain = { id: 7, subject: "plain", status: "pending" };
	const train = rig({ todo: "ledger" });
	assert.match((await train.todo(file(train, plain))).reason ?? "", /a train's list is never imported/);
	const coordinator = main("coordinator");
	assert.match((await coordinator.todo(file(coordinator, { ...plain, metadata: { sb: TRAIN_TODO } }))).reason ?? "", /a train todo is the integrator's/);
	const integrator = main("integrator");
	// A completed train todo without its result would be refused if it were judged again (as a create of it is: "completed needs a result").
	seed(integrator, { id: 1, subject: "old train", status: "completed", metadata: { sb: TRAIN_TODO } });
	const appended = await integrator.todo(file(integrator, plain));
	assert.equal(appended.ok, true, appended.reason ?? "");
	assert.deepEqual(integrator.list.tasks.map((t) => [t.id, t.subject, (t.origin as Json | undefined)?.id]), [[1, "old train", undefined], [2, "plain", 7]]);
});

test("an append import never brings a train todo of another project's integrator, nor a train step, into a main's list", async () => {
	const file = (r: ReturnType<typeof rig>, ...tasks: Json[]) => {
		const path = join(r.root, "move.json");
		writeFileSync(path, JSON.stringify({ kind: "todo/move-v1", moveId: "move-2", from: "sess-old", to: "sess-pi-1", tasks }));
		return { action: "import", path, append: true };
	};
	const integrator = main("integrator");
	seed(integrator, { id: 1, subject: "our train", status: "pending", metadata: { sb: TRAIN_TODO } });
	const theirs = await integrator.todo(file(integrator, { id: 3, subject: "their train", status: "pending", metadata: { sb: { ...TRAIN_TODO, project: "globex" } } }));
	assert.equal(theirs.ok, false);
	assert.match(theirs.reason ?? "", /names project globex; this integrator's is acme/);
	const stepTodo = { id: 4, subject: "a train's step", status: "pending", metadata: { sb: { v: 1, kind: "assemble", project: "acme", app: "web", train: CODE, round: 1, spec: {} } } };
	const step = await integrator.todo(file(integrator, stepTodo));
	assert.equal(step.ok, false);
	assert.match(step.reason ?? "", /metadata\.sb\.kind must be train/);
	// One bad arrival refuses the whole batch: the plain one beside it does not land either.
	const mixed = await integrator.todo(file(integrator, { id: 2, subject: "plain", status: "pending" }, stepTodo));
	assert.equal(mixed.ok, false);
	assert.deepEqual(integrator.list.tasks.map((t) => t.id), [1], "nothing appended");
});
