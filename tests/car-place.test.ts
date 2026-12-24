import assert from "node:assert/strict";
import { test } from "node:test";
import { type ForwardRecord } from "../src/server/carbook.ts";
import { headLanded, type Slip, slipsOf, type Where, whereIs, whereOf } from "../src/server/carplace.ts";
import type { TodoLife } from "../src/server/cartodos.ts";
import { emptyCar } from "../src/train/cars.ts";

// The table "Where the work is now" of docs/specs/2026-12-23-car-settle.md, one test for each row and by its number.

const T = "t_k7wrx2jzfq", T2 = "t_abcdefgh23", A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40);
const T0 = Date.parse("2026-12-24T00:00:00Z"), at = (min: number) => new Date(T0 + min * 60_000).toISOString(), by = { session: "integ", name: "integ", role: "main" as const };
type State = [state: "received" | "returned" | "dropped" | "landed", min: number];
interface Trip { head: string; sent: number; states?: State[]; app?: string; branch?: string; todo?: string; from?: string; ticket?: string }
/** A car once it has a state, else a slip that waits. */
const world = (...trips: Trip[]) => {
	const lives: TodoLife[] = [], forwards: ForwardRecord[] = [];
	for (const { head, sent, states = [], app = "web", branch = "fix", todo, from = "me", ticket = "MP-1" } of trips) {
		const car = { app, tickets: [ticket], branch, head, ...(todo ? { todo } : {}) };
		if (!states.length) { forwards.push({ fwd: "e".repeat(16), from, to: ["integ"], at: T0 + sent * 60_000, slips: [{ ...car, coordinator: from }] }); continue; }
		const file = { ...emptyCar({ project: "acme", ...car, coordinator: from }), sent: at(sent) };
		file.states = states.map(([state, min]) => ({ state, at: at(min), by, ...(state === "received" ? { train: "2026-12-24-ha", departs: "next" } : state === "landed" ? { version: "1", commit: head } : { reason: "gate red" }) }));
		lives.push({ project: "acme", key: `${app}-${head}-${sent}`, file });
	}
	return slipsOf(lives, forwards);
};
const said = (w: Where | undefined) => w && `${w.is} ${w.slip.head[0]}/${w.slip.app}`;
/** Where the work of the first slip of `head` is, for `app`. */
const of = (slips: Slip[], head = A, app = "web") => said(whereOf(slips.find((s) => s.head === head && s.app === app)!, slips));
const head = (slips: Slip[], h = A) => said(whereIs(slips.filter((s) => s.head === h), slips));

test("1 nothing known, or only that it ended: unknown, which is no landing", () => {
	assert.equal(whereIs([], []), undefined);
	const [s] = world({ head: A, sent: 0, states: [["received", 1]] });
	assert.equal(whereOf({ ...s!, unread: true }, []), undefined);
});
test("2 no answer: waits", () => assert.equal(of(world({ head: A, sent: 0 })), "waits a/web"));
test("3 received: rides", () => assert.equal(of(world({ head: A, sent: 0, states: [["received", 1]] })), "rides a/web"));
test("4 landed: landed", () => assert.equal(of(world({ head: A, sent: 0, states: [["received", 1], ["landed", 2]] })), "landed a/web"));
test("5 came back and nothing since: back", () => { for (const end of ["returned", "dropped"] as const) assert.equal(of(world({ head: A, sent: 0, states: [["received", 1], [end, 2]] })), "back a/web"); });
test("6 a later slip of the branch, whatever todo it names: where that one is, whichever was answered first", () => {
	for (const todo of [T, T2, "none", undefined]) for (const b of [undefined, [["received", 5]], [["received", 30]]] as (State[] | undefined)[]) {
		const slips = world({ head: A, sent: 0, todo: T, states: [["received", 1], ["returned", 20]] }, { head: B, sent: 4, todo, states: b });
		assert.equal(of(slips), b ? "rides b/web" : "waits b/web");
	}
	const chain = world({ head: A, sent: 0, states: [["returned", 9]] }, { head: B, sent: 2, states: [["returned", 8]] }, { head: C, sent: 4, states: [["received", 5], ["landed", 7]] });
	assert.equal(of(chain), "landed c/web", "through every trip");
});
test("7 the same head again, also with its branch corrected: the new trip", () => {
	for (const branch of ["fix", "right"]) assert.equal(of(world({ head: A, sent: 0, states: [["returned", 1]] }, { head: A, sent: 2, branch })), "waits a/web");
});
test("8 the same head sent since for another app: that car", () => {
	const slips = world({ head: A, sent: 0, states: [["returned", 1]] }, { head: A, sent: 2, app: "api", states: [["received", 3], ["landed", 4]] });
	assert.deepEqual([of(slips), head(slips), headLanded(A, slips)?.at], ["landed a/api", "landed a/api", T0 + 4 * 60_000]);
});
test("9 two apps sent before the first came back: each its own answer, and the head is not landed", () => {
	const slips = world({ head: A, sent: 0, states: [["received", 1], ["returned", 9]] }, { head: A, sent: 0, app: "api", states: [["received", 1], ["landed", 5]] });
	assert.deepEqual([of(slips), of(slips, A, "api"), head(slips), headLanded(A, slips)], ["back a/web", "landed a/api", "back a/web", undefined]);
});
test("10 and 11 another branch sent since: that car with the same todo, else other work", () => {
	const since = (todo: string | undefined, sent = 3) => of(world({ head: A, sent: 0, todo: T, states: [["returned", 2]] }, { head: B, sent, branch: "other", todo, states: [["received", 9]] }));
	assert.deepEqual([since(T), since(T2), since(undefined), since("none"), since(T, 1)], ["rides b/web", "back a/web", "back a/web", "back a/web", "back a/web"]);
});
test("12 a later slip takes the place only of a car that came back", () => {
	for (const [end, is] of [[[], "rides"], [[["landed", 2]], "landed"]] as [State[], string][]) assert.equal(of(world({ head: A, sent: 0, states: [["received", 1], ...end] }, { head: B, sent: 3 })), `${is} a/web`);
});
test("13 of two slips of a branch without an answer only the later counts, and the work of the earlier one is in it", () => {
	assert.deepEqual(world({ head: A, sent: 0 }, { head: B, sent: 1 }).map((s) => s.head), [B]);
	assert.deepEqual(world({ head: A, sent: 0, todo: T }, { head: B, sent: 1, todo: "none" }).map((s) => [s.head, s.todo, s.took]), [[B, "none", [T]]]);
});
test("14 another session's slip takes the place only with the ticket or the todo in common", () => {
	const other = (over: Partial<Trip>) => of(world({ head: A, sent: 0, todo: T, states: [["returned", 2]] }, { head: B, sent: 3, from: "next", ticket: "MP-9", ...over }));
	assert.deepEqual([other({ ticket: "MP-1" }), other({ todo: T }), other({})], ["waits b/web", "waits b/web", "back a/web"]);
});
test("15 several cars: what flies speaks for all, then what came back, then unknown; landed when all have, with the last", () => {
	const car = (h: string, end?: State[0], min = 5): Trip => ({ head: h, sent: 0, branch: h, states: [["received", 1], ...(end ? [[end, min] as State] : [])] });
	const all = (...trips: Trip[]) => { const slips = world(...trips); return whereIs(slips, slips); };
	assert.deepEqual([said(all(car(A, "returned"), car(B, "landed"), car(C))), said(all(car(A, "returned"), car(B, "landed"))), said(all(car(A, "landed", 9), car(B, "landed", 5)))], ["rides c/web", "back a/web", "landed a/web"]);
	const slips = world(car(A, "landed"), car(B, "landed"));
	assert.equal(whereIs([slips[0]!, { ...slips[1]!, unread: true }], slips), undefined);
});
test("a todo that a car was said to carry long after its return makes no circle", () => {
	const slips = world({ head: A, sent: 70, todo: T, states: [["returned", 20]] }, { head: A, sent: 60, app: "api", todo: T, states: [["returned", 30]] });
	assert.deepEqual([of(slips), of(slips, A, "api")], ["back a/web", "back a/web"]);
});
test("7 comes before 10: a head sent again is where its new trip is, though a car of another branch with the todo was sent between", () => {
	const slips = world({ head: A, sent: 0, todo: T, states: [["returned", 2]] }, { head: B, sent: 3, branch: "other", todo: T, states: [["returned", 5]] }, { head: A, sent: 4, todo: T, states: [["received", 6], ["landed", 7]] });
	assert.equal(said(whereOf(slips[0]!, slips)), "landed a/web");
	assert.ok(headLanded(A, slips), "what waits on the head goes on");
});
test("a branch used again for other work takes no todo over that went on with another branch; without such a car it is the work itself", () => {
	const a: Trip = { head: A, sent: 0, todo: T, states: [["returned", 2]] }, b: Trip = { head: B, sent: 3, branch: "other", todo: T, states: [["received", 4], ["landed", 5]] };
	for (const todo of [T2, "none", undefined]) {
		const c: Trip = { head: C, sent: 6, todo, states: [["received", 7]] };
		assert.deepEqual([of(world(a, b, c)), of(world(a, c))], ["landed b/web", "rides c/web"], String(todo));
	}
	assert.equal(of(world(a, b, { head: C, sent: 6, todo: T, states: [["received", 7]] })), "rides c/web", "with the todo it is the work again");
});
