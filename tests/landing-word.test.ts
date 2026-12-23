import assert from "node:assert/strict";
import { test } from "node:test";
import { bodyOf } from "../src/header.ts";
import { landings, landingWord } from "../src/server/landingword.ts";
import type { TodoLife } from "../src/server/cartodos.ts";
import { type CarFile, emptyCar } from "../src/train/cars.ts";

// docs/specs/2026-12-23-car-settle.md, "The integrator and the train": the landing message to the releaser is built by sb from the cars' records.

const NOW = Date.parse("2026-12-24T03:00:00Z"), MIN = 60_000, CODE = "2026-12-24-ha", OTHER = "2026-12-24-hb", at = (min: number) => new Date(NOW - min * MIN).toISOString();
const by = { session: "train-1", name: "train 1224ha", role: "train" as const, workspace: "wA" };
type End = [state: "returned" | "dropped" | "landed", min: number, more?: Record<string, unknown>] | undefined;
const life = (n: number, end: End, over: Partial<CarFile> = {}, train = CODE): TodoLife => {
	const file: CarFile = { ...emptyCar({ project: "acme", app: "web", tickets: [`MP-${n}`], branch: `b${n}`, head: String(n).repeat(40), coordinator: "sender" }), ...over };
	file.states.push({ state: "received", at: at(120), by: { ...by, role: "main" }, train, departs: "next" });
	if (end) file.states.push({ state: end[0], at: at(end[1]), by, ...(end[0] === "landed" ? { version: "1.68.0", commit: "9".repeat(40), verified: ["ws01"] } : { reason: "gate red: api" }), ...end[2] });
	return { project: "acme", key: `web-${n}`, file };
};
function world(lives: TodoLife[]) {
	let clock = NOW, seat: string | null | undefined = "rel-1", asked = 0, take = true;
	const sent: { to: string; text: string; id: string; noWake?: boolean }[] = [];
	const tell = landingWord({
		now: () => clock, releaser: async () => (asked++, seat), tower: (workspace) => `tower-${workspace}`,
		book: { todoRead: () => ({ lives, forwards: [] }), updateTodo: (_p, key, _e, change) => { const l = lives.find((x) => x.key === key)!; l.notice ??= { v: 1, states: {} }; change((l.notice.todo ??= { done: {} })); } },
		intercom: () => ({ listSessions: async () => [], send: async (to: string, m: { text: string; messageId: string; noWake?: boolean }) => (sent.push({ to, text: bodyOf(m.text), id: m.messageId, ...(m.noWake ? { noWake: true } : {}) }), { delivered: take, delivery: take ? "socket_delivered" : "failed" }) }) as never,
	});
	return { tell, sent, seat: (id?: string | null) => void (seat = id), take: (v: boolean) => void (take = v), tick: (ms: number) => void (clock += ms), now: () => clock, asked: () => asked };
}

test("a landing goes to the releaser once, when the train's last car has its end: app, version, targets, cars, heads, commits, and what did not land", async () => {
	const lives = [life(1, ["landed", 5]), life(2, undefined), life(3, ["dropped", 30, { round: 1, evidence: "/e" }])], w = world(lives);
	await w.tell();
	assert.deepEqual([w.sent, w.asked()], [[], 0], "MP-2 rides on");
	lives[1] = life(2, ["landed", 1]);
	await w.tell(); await w.tell();
	assert.deepEqual(w.sent.map((s) => [s.to, s.noWake]), [["rel-1", undefined]]);
	assert.equal(w.sent[0]!.text, [
		"sb: landed: acme/web 1.68.0, train 1224ha, read back at that version on ws01.",
		"Cars: MP-1 (111111111111) as 999999999999; MP-2 (222222222222) as 999999999999.",
		"Not landed: MP-3 (333333333333) dropped: gate red: api.",
		"sb wrote this from the cars' records. Ask the integrator for holds before you release.",
	].join("\n"));
});

test("a car without an end holds the word ten minutes at most, and is named; a landing after the word is told too", () => {
	assert.deepEqual(landings([life(1, ["landed", 9]), life(2, undefined)], NOW), []);
	assert.deepEqual(landings([life(1, ["landed", 10]), life(2, undefined)], NOW).map((t) => t.open.map((f) => f.car.tickets[0])), [["MP-2"]]);
	const told = { v: 1 as const, states: {}, todo: { done: { releaser: { at: at(1), how: "rel-1" } } } };
	assert.deepEqual(landings([{ ...life(1, ["landed", 9]), notice: told }], NOW), []);
	assert.equal(landings([{ ...life(1, ["landed", 9]), notice: told }, life(2, ["landed", 1])], NOW).length, 1);
});

test("a landing from before sb sent these stays the integrator's: no flood at the first start", () => {
	assert.deepEqual(landings([life(1, ["landed", 5, { verified: undefined }])], NOW), []);
	assert.equal(landings([life(1, ["landed", 5, { verified: undefined }]), life(2, ["landed", 1])], NOW)[0]!.landed.length, 2, "a train that lands more after it is told whole");
});

test("a car that a later train carried is that train's; a landing without a release says so", () => {
	const [t] = landings([life(1, ["landed", 5, { carrier: OTHER, version: undefined, reason: "docs only", verified: [] }])], NOW);
	assert.equal(t!.code, OTHER);
});

test("no releaser, or one that is not reached: looked for once a minute, and the next one gets it", async () => {
	const w = world([life(1, ["landed", 5])]);
	w.seat(undefined);
	for (let i = 0; i < 12; i++) (await w.tell(), w.tick(5_000));
	assert.deepEqual([w.sent, w.asked()], [[], 1]);
	w.seat("rel-2"); w.take(false);
	await w.tell(); w.tick(MIN); w.take(true); await w.tell(); w.tick(MIN); await w.tell();
	assert.deepEqual(w.sent.map((s) => s.to), ["rel-2", "rel-2"]);
	assert.equal(w.sent[0]!.id, w.sent[1]!.id, "the same id, so a copy that did arrive is dropped");
});

test("F013 a landing that no releaser takes for an hour is told to the integrator's tower in one note a day, and still goes to the next releaser", async () => {
	const lives = [life(1, ["landed", 5]), life(2, ["landed", 3], {}, OTHER)], w = world(lives);
	w.seat(null);
	const run = async (min: number) => { for (let i = 0; i < min; i++) (await w.tell(), w.tick(MIN)); };
	await run(70);
	assert.equal(w.sent.length, 0, "Herdr or the broker did not answer: nobody knows whether there is one");
	w.seat(undefined); w.take(false);
	await w.tell(); w.tick(MIN);
	w.take(true);
	await run(30);
	assert.deepEqual(w.sent.map((s) => s.to), ["tower-wA", "tower-wA"], "asked again until the tower has it, and then no more");
	assert.equal(w.sent[1]!.text, "acme has no live releaser, and these landings wait for one for an hour or more: acme/web 1.68.0, train 1224ha; acme/web 1.68.0, train 1224hb. If a main should release them, ask the boss for a releaser; sb hands them to it. Otherwise nothing is left to do; the next ones come in one note a day.");
	assert.equal(w.sent[1]!.noWake, true);
	for (const [n, code] of [[3, "2026-12-24-hc"], [4, "2026-12-24-hd"]] as const) { lives.push(life(n, ["landed", 5 - (w.now() - NOW) / MIN], {}, code)); await run(120); }
	assert.equal(w.sent.length, 2, "more landings the same day wait for the next note");
	w.tick(20 * 60 * MIN);
	await run(2);
	assert.equal(w.sent.length, 3);
	assert.match(w.sent.at(-1)!.text, /for an hour or more: acme\/web 1\.68\.0, train 1224hc; acme\/web 1\.68\.0, train 1224hd\. If/);
	w.seat("rel-2");
	await run(1);
	assert.deepEqual(w.sent.slice(3).map((s) => s.to), ["rel-2", "rel-2", "rel-2", "rel-2"]);
});
