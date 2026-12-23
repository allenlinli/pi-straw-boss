import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveBoard } from "../src/boardauto.ts";
import { planOf } from "../src/boardplan.ts";
import { capOfTodos, capTasksOf } from "../src/capacity.ts";
import { todosOf } from "../src/items.ts";
import { waitIndexer } from "../src/pool/waitindex.ts";
import { launchOf } from "../src/queue/launch.ts";
import { ridingLinks } from "../src/todo/handed.ts";
import { headline, orderedOpen } from "../src/todo/order.ts";

// docs/specs/2026-12-23-car-settle.md: a todo handed over with its car is completed, and still holds what it blocks until every link it went to has landed (pi-todo-ledger CONTRACT.md, "Dependents"). A reader that looks at
// the status alone starts dependents too early.

const CAR = "car:817d7ebf1", OTHER = "car:a2e6a6c1e", UID = "t_k7wrx2jzfq";
const over = (to = CAR) => ({ to, receipt: "received by integ web", line: "train 1224ha, car 817d7ebf1", at: "2026-12-24T00:14:00Z" });
const settled = (link = CAR) => ({ link, line: "landed 1.68.0 @ 9f9f9f9", at: "2026-12-24T06:20:00Z" });
const list = (first: Record<string, unknown>) => ({ v: 1, sessionId: "s", nextId: 4, tasks: [
	{ id: 1, uid: UID, subject: "MP-1 the fix", status: "completed", order: 1, ...first },
	{ id: 2, uid: "t_abcdefgh23", subject: "use the fix", status: "pending", order: 2, blockedBy: [1] },
] });
const riding = list({ handedOver: over() }), landed = list({ handedOver: over(), settled: [settled("car:817d7ebf1e40")] }), plain = list({});

test("a handed-over todo rides until every link it went to has landed; a car matches by a shorter sha", () => {
	assert.deepEqual(ridingLinks(riding.tasks[0]), [CAR]);
	assert.deepEqual(ridingLinks(landed.tasks[0]), []);
	assert.deepEqual(ridingLinks({ status: "completed", handedOver: over(`${CAR} ${OTHER}`), settled: [settled()] }), [OTHER]);
	assert.deepEqual(ridingLinks({ status: "in_progress", handedOver: over() }), [], "a reopened todo is no longer handed over");
	for (const odd of [undefined, null, {}, { status: "completed" }, { status: "completed", handedOver: 4 }, { status: "completed", handedOver: over("some prose") }]) assert.deepEqual(ridingLinks(odd), []);
});

test("its dependents are not ready, not next, and not free to launch before the landing", () => {
	const ready = (s: typeof riding) => capOfTodos(capTasksOf(s), s).ready.map((r) => r.todo);
	assert.deepEqual([ready(riding), ready(landed), ready(plain)], [[], [2], [2]]);
	const next = (s: typeof riding) => { const rows = todosOf(s, "board")!; return headline(orderedOpen(rows)!, 0, rows); };
	assert.deepEqual([next(riding), next(landed), next(plain)], ["waiting", "next use the fix", "next use the fix"]);
	const blockers = (s: typeof riding) => launchOf(capTasksOf(s), undefined, "t_abcdefgh23").blockers;
	assert.deepEqual([blockers(riding), blockers(landed)], [[1], []]);
	const after = (s: typeof riding) => planOf(todosOf(s, "board")!, (t) => t)!.nodes.map((n) => [n.id, n.after]);
	assert.deepEqual([after(riding), after(landed)], [[[2, [1]]], [[2, undefined]]]);
	assert.equal(capOfTodos(capTasksOf(riding), riding).open, 1, "it is no open todo of the session either");
});

test("the wait index calls it finished only at the landing, so a wait on it in another session holds too", () => {
	const index = (s: typeof riding) => waitIndexer()(s, 0);
	assert.deepEqual([index(riding).closed, index(riding).waitTodos?.map((t) => t.id)], [undefined, [2]]);
	assert.deepEqual(index(landed).closed, [{ id: 1, uid: UID }]);
});

test("the board says where the work is", () => {
	const items = (s: typeof riding) => deriveBoard({ todos: todosOf(s, "board"), root: "/r", at: 0 } as never)!.text.items.map((i) => [i.t, i.done]);
	assert.deepEqual(items(riding), [["use the fix", false], ["MP-1 the fix · train 1224ha, car 817d7ebf1", true]]);
	assert.deepEqual(items(landed), [["use the fix", false], ["MP-1 the fix", true]]);
	assert.equal(todosOf(riding)![0]!.handed, "train 1224ha, car 817d7ebf1");
});
