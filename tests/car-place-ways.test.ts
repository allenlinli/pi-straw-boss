import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { HOUR, main, MIN, scene, type Scene, settleDown, TOWER } from "./car-scene.ts";

// docs/specs/2026-12-23-car-settle.md, "Where the work is now", as the todo, the pool item and the tower see it: the same car sent again another way after it came back.

const A = "a".repeat(40), B = "b".repeat(40), open: Scene[] = [];
afterEach(() => open.splice(0).forEach((t) => t.w.done()));
async function claimed() {
	const t = await scene(), item = (open.push(t), t.post("T-15 the fix")), m = await main(t), id = await m.claim(item);
	return { t, m, item, id };
}
/** What the tower was told, but for the word that a later slip of a wrapped sender waits for its answer. */
const offers = (t: Scene) => t.sent.filter((s) => s.to === TOWER && !/has no answer yet.*There is nothing to rework/.test(s.text)).map((s) => s.text);

for (const stays of [true, false]) test(`R4-F001 a car returned for the wrong app and sent again for the right one: its landing settles the todo and ends the item, its sender ${stays ? "there" : "wrapped at the receipt"}`, async () => {
	const { t, m, item, id } = await claimed(), mains = () => (stays ? [m] : []);
	if (stays) await m.call({ action: "create", subject: "use it", blockedBy: [id] });
	m.send(A, { app: "web", todo: `#${id}` });
	await t.set("returned", A, "web", { reason: "wrong app: this is api" });
	await settleDown(t, [m]);
	m.send(A, { app: "api", todo: `#${id}` });
	await t.set("received", A, "api");
	await settleDown(t, [m]);
	if (!stays) m.wrap();
	await settleDown(t, mains(), 4, HOUR);
	assert.equal(t.item(item).state, "claimed", "the work rides");
	await t.set("landed", A, "api");
	await settleDown(t, mains());
	await settleDown(t, mains(), 3, 20 * MIN);
	assert.deepEqual([t.item(item).state, offers(t)], ["done", []]);
	if (stays) assert.match(m.msgs.join("\n"), /«use it» can go on/);
});

for (const names of ["another todo", "no todo", "a new todo, once the copy is cleared"] as const) for (const first of ["return", "receipt"] as const) test(`R4-F002 the rework goes with ${names}, the ${first} first: the item stays the train's while it rides, and is done with its landing`, async () => {
	const { t, m, item, id } = await claimed();
	m.send(A, { todo: `#${id}` });
	await t.set("received", A);
	await settleDown(t, [m]);
	assert.equal(m.task(id).status, "completed");
	if (names.startsWith("a new")) await m.call({ action: "clear" });
	await m.call({ action: "create", subject: "fix the review finding" });
	const rework = m.tasks().at(-1)!.id;
	if (names === "no todo") await m.call({ action: "create", subject: "and the other one" }); // of two, sb cannot tell which one goes with the car
	m.send(B, names === "no todo" ? {} : { todo: `#${rework}` });
	for (const x of m.tasks()) if (x.status !== "completed") await m.call({ action: "update", id: x.id, status: "completed" });
	m.wrap();
	const back = () => t.set("returned", A, "web", { reason: "superseded" }), got = () => t.set("received", B);
	for (const step of first === "return" ? [back, got] : [got, back]) { await step(); await settleDown(t, [], 3); assert.equal(t.item(item).state, "claimed"); }
	await settleDown(t, [], 4, HOUR);
	assert.deepEqual([t.item(item).state, offers(t)], ["claimed", []], "nobody else is offered work that rides");
	await t.set("landed", B);
	await settleDown(t, []);
	assert.deepEqual([t.item(item).state, offers(t)], ["done", []]);
});

test("a return whose later slip carries another todo opens its own todo again, and its sender hears both", async () => {
	const { t, m, id } = await claimed();
	m.send(A, { todo: `#${id}` });
	await t.set("received", A); await settleDown(t, [m]);
	m.send(B, { todo: "none" });
	await t.set("returned", A, "web", { reason: "superseded" });
	await settleDown(t, [m]);
	assert.equal(m.task(id).status, "in_progress");
	assert.match(t.sent.filter((s) => s.to === m.id).at(-1)!.text, new RegExp(`takes its place: there is nothing to rework\\. Todo #${id} is open again, since that slip does not carry it: send the slip again with todo: #${id}, or complete the todo`));
});
