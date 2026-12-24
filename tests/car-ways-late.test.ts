import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { writeCarry } from "../src/carry.ts";
import { HOUR, type Main, main, MIN, scene, type Scene, SEC, settleDown, TOWER } from "./car-scene.ts";
import { slipBlock } from "./train-guard-rig.ts";

// docs/specs/2026-12-23-car-settle.md: what a car's sender still gets when it was away, slow, asleep or replaced at the wrong moment.

const A = "a".repeat(40), B = "b".repeat(40), DAY = 24 * HOUR, open: Scene[] = [];
afterEach(() => open.splice(0).forEach((t) => t.w.done()));
async function world(...subjects: string[]) {
	const t = await scene(), m = (open.push(t), await main(t));
	for (const subject of subjects) await m.call({ action: "create", subject });
	if (subjects.length) await m.call({ action: "update", id: 1, status: "in_progress" });
	return { t, m };
}
/** A rotation up to the new session's first look, which comes before its import. */
async function rotated(t: Scene, old: Main, id: string) {
	old.record({ handedOver: { at: t.w.now(), to: id, rotated: true } });
	writeCarry(t.w.stateDir, id, { from: old.id, fromFile: old.file, at: t.w.now() });
	t.heirs[old.id] = id; t.live.delete(old.id);
	return main(t, id);
}
const status = (m: Main) => m.tasks().map((x) => `#${x.id} ${x.status}`), toTower = (t: Scene) => t.sent.filter((s) => s.to === TOWER);

test("R4-F004 a landing around a rotation: the steps wait for the import, which finds the list still empty", async () => {
	const { t, m } = await world("T-15 the fix", "something else");
	m.send(A, { todo: "#1", then: "check ws01" });
	await t.set("received", A); await settleDown(t, [m]);
	await t.set("landed", A);
	const next = await rotated(t, m, "sess-next-1");
	await next.look();
	assert.deepEqual(next.tasks(), []);
	await next.call({ action: "import", session: m.file });
	next.record();
	await settleDown(t, [next]);
	assert.deepEqual(status(next), ["#1 completed", "#2 pending", "#3 pending"]);
	assert.match(next.task(3).description!, /check ws01/);
	assert.match(t.sent.filter((s) => s.to === next.id).at(-1)!.text, /What you still do is todo #3/);
});
test("R4-F004 a predecessor's list that never comes holds the steps up for half an hour, not for ever", async () => {
	const { t, m } = await world("T-15 the fix");
	m.send(A, { todo: "#1", then: "check ws01" });
	await t.set("received", A); await settleDown(t, [m]);
	await t.set("landed", A);
	const next = await rotated(t, m, "sess-next-1");
	await next.look(); t.w.tick(31 * MIN); await next.look();
	assert.match(next.tasks()[0]!.description!, /check ws01/);
});

test("the receipt and the landing of a wrapped sender's car, both heard at once: its steps are a pool item", async () => {
	const { t, m } = await world();
	m.send(A, { todo: "none", then: "check ws01" });
	m.wrap();
	await t.set("received", A); t.w.tick(SEC); await t.set("landed", A);
	await settleDown(t, []);
	assert.deepEqual(t.items().map((i) => /check ws01/.test(i.task.description ?? "")), [true]);
});

test("a corrected todo holds from its slip on, whoever has the list by the next look", async () => {
	const { t, m } = await world("T-15 the fix", "T-15 the other half");
	m.send(A, { todo: "#1" });
	await t.set("received", A); await settleDown(t, [m]);
	let kicked = 0;
	Object.assign(t.w.deps, { onChange: () => void kicked++ });
	m.send(A, { todo: "#2" });
	assert.equal(kicked, 1, "the slip itself makes the server look");
	await t.tick();
	const next = await rotated(t, m, "sess-next-1");
	await next.call({ action: "import", session: m.file });
	const last = await rotated(t, next, "sess-next-2");
	await last.call({ action: "import", session: next.file });
	await settleDown(t, [last]);
	assert.deepEqual(status(last), ["#1 in_progress", "#2 completed"]);
});
test("a todo corrected just after a server start, before the car is taken back, is not put back by the older slip", async () => {
	const { t, m } = await world("T-15 the fix", "T-15 the other half");
	m.send(A, { todo: "#1" });
	await t.set("received", A); await settleDown(t, [m]);
	await t.restart();
	m.send(A, { todo: "#2" });
	await settleDown(t, [m]);
	assert.deepEqual(status(m), ["#1 in_progress", "#2 completed"]);
});

test("a slip nobody answers for a day holds its todo no longer, with nothing else going on", async () => {
	const { t, m } = await world("T-15 the fix");
	m.send(A, { todo: "#1", branch: "one" }); m.send(B, { todo: "#1", branch: "two" });
	await t.set("received", A); await settleDown(t, [m]);
	assert.deepEqual(status(m), ["#1 in_progress"], "the second car is not in");
	t.w.tick(DAY);
	await settleDown(t, [m]);
	assert.deepEqual(status(m), ["#1 completed"]);
});

test("a sender away for some minutes finds its steps in its own list; one away for longer leaves them to the pool", async () => {
	for (const long of [false, true]) {
		const { t, m } = await world("T-15 the fix");
		m.send(A, { todo: "#1", then: "check ws01" });
		await t.set("received", A); await settleDown(t, [m]);
		t.live.delete(m.id);
		await t.set("landed", A);
		for (let i = 0; i < (long ? 80 : 12); i++) await t.tick(15 * SEC);
		assert.equal(t.items().length, long ? 1 : 0);
		t.live.add(m.id);
		await settleDown(t, [m]);
		assert.equal(m.tasks().some((x) => /check ws01/.test(x.description ?? "")), !long, "in one place");
		if (!long) assert.match(t.sent.filter((s) => s.to === m.id).at(-1)!.text, /What you still do is todo #2/);
	}
});

test("one head that lands in another app days later brings its new steps", async () => {
	const { t, m } = await world("T-15 the fix", "T-15 for the api");
	for (const [app, n] of [["web", 1], ["api", 2]] as const) {
		m.send(A, { app, todo: `#${n}`, then: `check ${app}` });
		await t.set("received", A, app); await settleDown(t, [m]); await t.set("landed", A, app); await settleDown(t, [m]);
		await t.tick(4 * DAY);
	}
	assert.deepEqual(m.tasks().filter((x) => x.source).map((x) => /check (\w+)/.exec(x.description!)![1]), ["web", "api"]);
});

test("a received car that nobody takes back for a day after a start: the tower hears of it once, also over another start, and the item stays", async () => {
	const { t, m } = await world(), item = t.post("T-15 the fix"), n = await m.claim(item);
	m.send(A, { todo: `#${n}` });
	await t.set("received", A); await settleDown(t, [m]);
	m.wrap();
	t.w.opens.set("acme/2026-11-07-a", { main: "sess-train-1", sender: "sess-integ-1" }); // its train may still run, and no board says so
	await t.restart();
	for (let i = 0; i < 23; i++) { await t.tick(HOUR); await t.look(); }
	assert.deepEqual(toTower(t), []);
	for (let i = 0; i < 6; i++) { await t.tick(HOUR); await t.look(); }
	const [word, ...more] = toTower(t);
	assert.deepEqual(more, []);
	assert.match(word!.text, new RegExp(`^acme/web T-15 at a{40} was received .* sb cannot tell whether it landed.*pool item ${item}`));
	await t.restart();
	for (let i = 0; i < 10; i++) { await t.tick(6 * HOUR); await t.look(); }
	assert.deepEqual([toTower(t).length, t.item(item).state], [1, "claimed"]);
	// The word asks for a slip sent again: the car gets its end that way, and the item with it.
	t.slip(slipBlock({ head: A, coordinator: m.id }), m.id);
	await t.set("received", A); await t.set("landed", A);
	await settleDown(t, []);
	assert.equal(t.item(item).state, "done");
});

test("a todo corrected by a session that has itself rotated since is still corrected", async () => {
	const { t, m } = await world("T-15 the fix", "T-15 the other half"), chain = [m];
	m.send(A, { todo: "#1" });
	await t.set("received", A); await m.look();
	for (const id of ["sess-next-1", "sess-next-2", "sess-next-3"]) {
		const last = chain.at(-1)!, next = await rotated(t, last, id);
		await next.call({ action: "import", session: last.file });
		await next.look();
		if (id === "sess-next-2") next.send(A, { todo: "#2" });
		chain.push(next);
	}
	await settleDown(t, [chain.at(-1)!]);
	assert.deepEqual(status(chain.at(-1)!), ["#1 in_progress", "#2 completed"]);
});

for (const names of ["no todo", "another todo"] as const) test(`a car received before a start, whose slip is sent again with ${names}: the todo it went with comes back with it`, async () => {
	const { t, m } = await world("T-15 the fix", "T-15 the other half");
	m.send(A, { todo: "#1", then: "check ws01" });
	await t.set("received", A); await settleDown(t, [m]);
	await t.restart();
	t.slip(slipBlock({ head: A, coordinator: m.id }) + (names === "no todo" ? "" : `\ntodo: ${m.task(2).uid}`), m.id);
	await t.set("received", A);
	await settleDown(t, [m]);
	assert.deepEqual(status(m), names === "no todo" ? ["#1 completed", "#2 pending"] : ["#1 in_progress", "#2 completed"]);
	await t.set("returned", A);
	await settleDown(t, [m]);
	assert.equal(m.task(names === "no todo" ? 1 : 2).status, "in_progress");
	assert.deepEqual(t.lives()[0]!.file.then, ["check ws01"]);
});
