import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { claimItem } from "../src/pool/store.ts";
import { HOUR, main, MIN, scene, type Scene, SEC, settleDown, TOWER } from "./car-scene.ts";

// docs/specs/2026-12-23-car-settle.md, "Where the work is now": a sender that is away before its own list has recorded the receipt. Its list then says nothing of the car, so everybody else has to ask the slips.

const A = "a".repeat(40), B = "b".repeat(40), open: Scene[] = [];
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
