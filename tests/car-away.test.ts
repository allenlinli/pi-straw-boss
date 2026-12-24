import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { claimItem } from "../src/pool/store.ts";
import { HOUR, main, MIN, scene, type Scene, SEC, settleDown, TOWER } from "./car-scene.ts";

// docs/specs/2026-12-23-car-settle.md, "Where the work is now": a sender that is away before its own list has recorded the receipt. Its list then says nothing of the car, so everybody else has to ask the slips.

const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40), open: Scene[] = [];
afterEach(() => open.splice(0).forEach((t) => t.w.done()));
async function claimed() {
	const t = await scene(), item = (open.push(t), t.post("T-15 the fix")), m = await main(t), id = await m.claim(item);
	m.record();
	return { t, m, item, id };
}
const away = async (t: Scene, ms: number) => { for (let at = 0; at < ms; at += 5 * MIN) { await t.tick(5 * MIN); await t.look(); } };
const second = (t: Scene, item: string) => { const got = claimItem(t.w.stateDir, t.key, item, { by: "sess-second-1", now: t.w.now() }); return "refusal" in got ? "refused" : "claimed"; };
const toTower = (t: Scene) => t.sent.filter((s) => s.to === TOWER).map((s) => s.text);

for (const answer of ["none yet", "received"] as const) test(`settle5-F001 the sender of a claimed item dies after its slip, answer: ${answer}: nobody else gets the item, and the landing ends it`, async () => {
	const { t, m, item, id } = await claimed();
	m.send(A, { todo: `#${id}` });
	t.live.delete(m.id);
	if (answer === "received") await t.set("received", A);
	await away(t, 3 * HOUR);
	assert.deepEqual([t.item(item).state, second(t, item)], ["claimed", "refused"]);
	if (answer !== "received") await t.set("received", A);
	await away(t, HOUR);
	assert.equal(second(t, item), "refused");
	await t.set("landed", A);
	await settleDown(t, []);
	assert.equal(t.item(item).state, "done");
});

test("settle5-F001 a second car of the todo that has no answer holds the item, though the car its list names has landed", async () => {
	const { t, m, item, id } = await claimed();
	m.send(A, { todo: `#${id}`, branch: "one" });
	await t.set("received", A); await settleDown(t, [m]);
	assert.equal(m.task(id).status, "completed");
	m.send(B, { todo: `#${id}`, branch: "two" });
	m.record(); t.live.delete(m.id);
	await t.set("landed", A);
	await away(t, HOUR);
	assert.equal(t.item(item).state, "claimed");
	await t.set("received", B); await t.set("landed", B);
	await settleDown(t, []);
	assert.equal(t.item(item).state, "done");
});

test("settle5-F001 the car of a sender that is away comes back: the item is open after half an hour, with the reason, and the tower is told to place that one", async () => {
	const { t, m, item, id } = await claimed();
	m.send(A, { todo: `#${id}` });
	t.live.delete(m.id);
	await away(t, HOUR);
	await t.set("returned", A, "web", { reason: "gate red" });
	for (let i = 0; i < 4; i++) await t.tick(MIN);
	assert.match(toTower(t).join("\n"), new RegExp(`Its pool item ${item} opens again with the reason: place that one, no second copy`));
	await t.look();
	assert.equal(t.item(item).state, "claimed", "it may be on its way back");
	await away(t, 40 * MIN);
	assert.equal(t.item(item).state, "open");
	assert.match(String(t.item(item).task.description), /its car came back: returned: gate red \(branch \S+, head a{12}\)/);
	assert.equal(second(t, item), "claimed");
});

test("what waits on the todo of a sender that is away hears of the landing", async () => {
	const { t, m, id } = await claimed(), { uid } = m.task(id);
	m.send(A, { todo: `#${id}` });
	t.live.delete(m.id);
	await t.set("received", A);
	assert.equal(t.w.cars.book.todoFate(uid!)?.where?.is, "rides");
	await t.set("landed", A);
	assert.equal(t.w.cars.book.todoFate(uid!)?.where?.is, "landed");
});

for (const [minutes, places] of [[5, "its list"], [45, "the pool"]] as const) test(`settle5-F002 a sender ${minutes} minutes away over the receipt and the landing: its todo is settled, what it blocks goes on, and the steps are in ${places} alone`, async () => {
	const { t, m, item, id } = await claimed();
	await m.call({ action: "create", subject: "use it", blockedBy: [id] });
	m.send(A, { todo: `#${id}`, then: "check ws01" });
	m.record(); t.live.delete(m.id);
	await t.set("received", A); await t.tick(MIN); await t.set("landed", A);
	for (let i = 0; i < minutes; i++) { await t.tick(MIN); await t.look(); }
	t.live.add(m.id);
	await settleDown(t, [m]); await settleDown(t, [m], 5, HOUR);
	const own = m.tasks().filter((x) => /check ws01/.test(x.description ?? "")).length, pool = t.items().filter((x) => /check ws01/.test(x.task.description ?? "")).length;
	assert.deepEqual([m.task(id).status, m.task(id).settled?.length, own, pool, t.item(item).state], ["completed", 1, minutes === 5 ? 1 : 0, minutes === 5 ? 0 : 1, "done"]);
	assert.match(m.msgs.join("\n"), /«use it» can go on: landed/);
});

test("settle5-F004 the steps are a todo already and the answer that says so was lost: a sender away for longer keeps them there", async () => {
	const { t, m, id } = await claimed();
	m.send(A, { todo: `#${id}`, then: "check ws01" });
	await t.set("received", A); await settleDown(t, [m]);
	await t.set("landed", A);
	m.net.lose = 9;
	await m.look();
	assert.ok(m.tasks().some((x) => /check ws01/.test(x.description ?? "")));
	m.record(); t.live.delete(m.id);
	await away(t, 2 * HOUR);
	assert.deepEqual(t.items().filter((x) => /check ws01/.test(x.task.description ?? "")), []);
});

for (const hours of [20, 30]) test(`settle5-F003 a received car nobody takes back, with a server start every ${hours} hours: the tower hears of it once`, async () => {
	const { t, m, item, id } = await claimed();
	m.send(A, { todo: `#${id}` });
	await t.set("received", A); await settleDown(t, [m]);
	m.wrap();
	t.w.opens.set("acme/2026-11-07-a", { main: "sess-train-1", sender: "sess-integ-1" });
	const heard: number[] = [];
	for (let i = 0; i < 10; i++) {
		await t.restart();
		for (let at = 0; at < 12; at++) await t.tick(15 * SEC);
		for (let h = 0; h < hours; h++) { await t.tick(HOUR); await t.look(); }
		heard.push(toTower(t).length);
	}
	assert.deepEqual([heard[0], heard.at(-1), t.item(item).state], [hours === 20 ? 0 : 1, 1, "claimed"]);
	assert.match(toTower(t)[0]!, /for a day/);
});
test("settle5-F003 a car taken back meanwhile gets its whole day when a later start leaves it unclaimed", async () => {
	const { t, m, id } = await claimed();
	m.send(A, { todo: `#${id}` });
	await t.set("received", A); await settleDown(t, [m]);
	m.wrap();
	for (let i = 0; i < 4; i++) { await t.restart(); for (let h = 0; h < 10; h++) await t.tick(HOUR); }
	assert.equal(t.lives().length, 1, "taken back each time");
	t.w.opens.set("acme/2026-11-07-a", { main: "sess-train-1", sender: "sess-integ-1" });
	await t.restart();
	for (let h = 0; h < 23; h++) await t.tick(HOUR);
	assert.deepEqual(toTower(t), []);
	for (let h = 0; h < 2; h++) await t.tick(HOUR);
	assert.equal(toTower(t).length, 1);
});

test("steps the pool cannot take and the tower was told of are not made a todo of the sender as well when it comes back", async () => {
	const t = await scene({ pool: false }), m = (open.push(t), await main(t));
	await m.call({ action: "create", subject: "T-15 the fix" }); await m.call({ action: "update", id: 1, status: "in_progress" });
	m.send(A, { todo: "#1", then: "check ws01" });
	m.record(); t.live.delete(m.id);
	await t.set("received", A); await t.set("landed", A);
	await away(t, HOUR);
	assert.match(toTower(t).join("\n"), /check ws01/);
	t.live.add(m.id);
	await settleDown(t, [m]);
	assert.deepEqual(m.tasks().map((x) => [x.id, x.status, x.settled?.length]), [[1, "completed", 1]]);
});

test("the tower hears the steps of every app the head of an absent sender landed in, before they are closed", async () => {
	const t = await scene({ pool: false }), m = (open.push(t), await main(t));
	await m.call({ action: "create", subject: "T-15 the fix" }); await m.call({ action: "update", id: 1, status: "in_progress" });
	m.send(A, { app: "api", todo: "#1", then: "check api" });
	await t.set("received", A, "api"); await settleDown(t, [m]);
	m.send(A, { app: "web", todo: "#1", then: "check web" });
	await t.set("received", A, "web"); await settleDown(t, [m]);
	m.record(); t.live.delete(m.id);
	await t.set("landed", A, "api"); await t.set("landed", A, "web");
	await away(t, HOUR);
	for (const step of [/check api/, /check web/]) assert.equal(toTower(t).filter((x) => step.test(x)).length, 1, String(step));
});

for (const end of ["landed", "returned"] as const) test(`settle5-F001 a slip that a later one of its branch replaced before any answer: the item goes with the later one, which names no todo and ${end}`, async () => {
	const { t, m, item, id } = await claimed();
	m.send(A, { todo: `#${id}` });
	t.w.tick(SEC);
	m.send(B, { todo: "none" });
	m.record(); t.live.delete(m.id);
	await away(t, HOUR);
	assert.equal(t.item(item).state, "claimed", "it waits");
	await t.set("received", B);
	await away(t, HOUR);
	assert.equal(t.item(item).state, "claimed", "it rides");
	await t.set(end, B, "web", end === "returned" ? { reason: "gate red" } : {});
	await away(t, 45 * MIN);
	assert.equal(t.item(item).state, end === "landed" ? "done" : "open");
	if (end === "returned") assert.match(String(t.item(item).task.description), /its car came back: returned: gate red/);
});

test("a todo is not opened again right after a server start while another of its cars is not taken back yet", async () => {
	const { t, m, id } = await claimed();
	m.send(A, { app: "api", todo: `#${id}` });
	await t.set("received", A, "api");
	m.send(A, { app: "web", todo: `#${id}` });
	await t.set("received", A, "web"); await settleDown(t, [m]);
	assert.equal(m.task(id).status, "completed");
	t.w.tick(SEC); m.send(A, { app: "api", todo: "none" });
	m.record(); t.live.delete(m.id);
	await t.tick(MIN); await t.set("landed", A, "api"); await t.tick(MIN);
	await t.restart(); t.w.tick(2 * SEC);
	t.live.add(m.id);
	await m.look();
	assert.equal(m.task(id).status, "completed", "its other car rides");
	await settleDown(t, [m]);
	await t.set("landed", A, "web"); await settleDown(t, [m]);
	assert.deepEqual([m.task(id).status, m.task(id).settled?.length], ["completed", 1]);
});

test("the same head sent again with todo: none before any answer takes the work out of the car", async () => {
	const { t, m, item, id } = await claimed();
	m.send(A, { todo: `#${id}` }); t.w.tick(SEC); m.send(A, { todo: "none" });
	assert.equal(t.w.cars.book.slips().some((s) => s.took), false);
	m.record(); t.live.delete(m.id);
	await away(t, HOUR);
	assert.equal(t.item(item).state, "open");
});

test("settle6-F001 a second main sends the car again and the server starts before its receipt: its own todo is handed over, not one of the first main that wrapped", async () => {
	const { t, m, item, id } = await claimed();
	m.send(A, { app: "api", branch: "one", todo: `#${id}` }); m.send(B, { app: "web", branch: "two", todo: `#${id}` });
	await t.set("received", A, "api"); await t.set("received", B, "web"); await settleDown(t, [m]);
	assert.equal(m.task(id).status, "completed");
	m.record(); m.wrap();
	await t.set("landed", A, "api"); await t.set("returned", B, "web", { reason: "gate red" });
	await away(t, 45 * MIN);
	assert.equal(t.item(item).state, "open");
	const next = await main(t, "sess-second-1"), n = await next.claim(item);
	next.record();
	await t.restart(); t.w.tick(2 * SEC);
	next.send(C, { app: "web", branch: "two", todo: `#${n}` });
	await t.set("received", C, "web"); await settleDown(t, [next]);
	assert.equal(next.task(n).status, "completed");
	next.wrap();
	await t.set("landed", C, "web"); await settleDown(t, []);
	assert.equal(t.item(item).state, "done");
});
