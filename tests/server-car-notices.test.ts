import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { carsDir } from "../src/train/board.ts";
import { runTrain } from "../src/server/traincmds.ts";
import { afterEach, test } from "node:test";
import { fieldsOf } from "../src/header.ts";
import { readBook } from "../src/server/logbook.ts";
import { CarBook } from "../src/server/carbook.ts";
import type { SavedBook } from "../src/server/carstore.ts";
import { AWAY_MS, rehydrator } from "../src/server/carrehydrate.ts";
import { CarNotices, type Intercom } from "../src/server/carnotices.ts";
import { carFileName, currentLife, noticeStatus, noticeSatisfied, receivedTold, type TerminalState, validateNoticeRecord } from "../src/train/cars.ts";
import { forwardEntry, slipBlock } from "./train-guard-rig.ts";
import { type CarCtx, trainCar } from "../src/traincar.ts";
import { carWorld, type CarWorld, COORD, INTEG, repo } from "./train-car-rig.ts";
import { SHA_A } from "./train-fixtures.ts";

// The sender of car notices (docs/specs/2026-11-07-train-workers.md §5.5, D14): one intercom message per (car, state) to the coordinator's session id, the broker's answer recorded, retries at 30 s, 2 min and 5 min on a clock the test moves, one `blocked` to the
// tower when the coordinator is not live or the retries are spent, and a restart that resumes from the records.

const worlds: CarWorld[] = [];
afterEach(() => worlds.splice(0).forEach((w) => w.done()));
type Answer = { delivered: boolean; delivery?: "socket_delivered" | "queued" | "failed" | "unknown"; reason?: string } | Error;
class FakeIntercom implements Intercom {
	sessions: { id: string; name?: string }[] = [{ id: COORD, name: "docs-main" }, { id: "sb-tower-wa", name: "tower" }];
	sent: { to: string; text: string; messageId?: string }[] = [];
	answers: Answer[] = [];
	fallback: Answer = { delivered: true, delivery: "socket_delivered" };
	listing: Error | undefined;
	lists = 0;
	listSessions = async () => { this.lists++; if (this.listing) throw this.listing; return this.sessions as never; };
	send = async (to: string, options: { text: string; messageId?: string }) => {
		this.sent.push({ to, text: options.text, ...(options.messageId ? { messageId: options.messageId } : {}) });
		const answer = this.answers.shift() ?? this.fallback;
		if (answer instanceof Error) throw answer;
		return { id: options.messageId ?? "m", ...answer };
	};
	to(id: string) { return this.sent.filter((s) => s.to === id); }
}
async function setup(o: { store?: boolean; successor?: (id: string) => string; direct?: () => boolean; wrapped?: (id: string) => Promise<boolean> } = {}) {
	const w = carWorld({ store: o.store });
	worlds.push(w);
	repo(w);
	await w.opened();
	w.forwarded();
	const ic = new FakeIntercom();
	const sender = new CarNotices({ book: w.book, wrap: o.wrapped && { ended: o.wrapped, logDir: w.dir }, now: w.now, intercom: () => ic, tower: (ws) => `sb-tower-${ws.toLowerCase()}`, ...o });
	const ctx: CarCtx = { cwd: "/", sessionManager: { getBranch: () => [forwardEntry(COORD)] } };
	await trainCar({ role: () => "main", train: () => undefined, manifest: () => undefined, client: w.integ, home: w.root }, { car: "T-15", state: "received", train: "2026-11-06-m", departs: "next train", project: "acme" }, ctx);
	const status = () => noticeStatus(w.book.read("acme")[0]!.notice, "received");
	return { w, ic, sender, status };
}
/** A car that came back, its receipt told: a state somebody must act on, so it reaches the tower when nobody else can be told. */
async function returned(o: Parameters<typeof setup>[0] = {}) {
	const t = await setup(o), { sessions } = t.ic;
	await t.sender.tick();
	await t.w.train.set({ car: { head: SHA_A }, state: "returned", fields: { reason: "gate red" } });
	t.ic.sent = [];
	t.ic.sessions = sessions;
	return { ...t, status: () => noticeStatus(t.w.book.read("acme")[0]!.notice, "returned") };
}
const SECOND = 1000;

test("the first notice for an old open receipt still reaches its coordinator", async () => {
	const { w, sender, ic, status } = await setup();
	w.tick(25 * 3600_000);
	await sender.tick();
	assert.equal(ic.to(COORD).length, 1);
	assert.equal(status().kind, "delivered");
});

for (const state of ["returned", "dropped", "landed"] as const) test(`after wrap: ${state} goes to the right place once, on the first look`, async () => {
	let wrapped = false;
	const { w, ic, sender } = await setup({ wrapped: async id => wrapped && id === COORD });
	await sender.tick();
	wrapped = true;
	ic.sessions = [];
	ic.sent = [];
	const evidence = `${w.root}/red`;
	w.freeze(evidence);
	if (state === "landed") w.merged(repo(w).pushed);
	await w.train.set({ car: { head: SHA_A }, state, fields: state === "landed" ? { version: "1", commit: repo(w).pushed } : state === "returned" ? { reason: "rework" } : { reason: "rework", round: 1, evidence } });
	await sender.tick();
	await sender.tick();
	const rows = readBook(w.dir, w.now()).entries;
	if (state === "landed") {
		assert.deepEqual(ic.sent, []);
		assert.deepEqual(rows.map(r => [r.kind, r.workspace, r.woke]), [["milestone", "wA", undefined]]);
		assert.ok(rows[0]!.text.includes(SHA_A) && rows[0]!.text.includes("T-15"));
	} else {
		assert.deepEqual(ic.sent.map(s => [s.to, fieldsOf(s.text)?.why]), [["sb-tower-wa", "blocked"]]);
		for (const word of [state, "T-15", SHA_A, "web", "rework", "topic"]) assert.ok(ic.sent[0]!.text.includes(word), word);
	}
	assert.deepEqual(noticeSatisfied(w.book.read("acme"), ["T-15"], state), [], "the train's notice gate passes");
});

for (const state of ["returned", "dropped", "landed"] as const) test(`restart without wrap: ${state} reaches the tower once if somebody must act on it, else the logbook`, async () => {
	const { w, ic, sender, status } = await setup({ store: true });
	await sender.tick();
	assert.equal(status().kind, "delivered");
	w.book.flush();
	ic.sessions = [{ id: INTEG }, { id: "sb-tower-wa" }];
	ic.sent = [];
	const book = new CarBook(w.deps as never);
	w.cars.book = book;
	const back = rehydrator({ book, now: w.now, sessions: async () => ic.sessions.map(s => s.id),
		successor: id => id, integrator: async () => INTEG, checkout: async () => w.checkout });
	await back.tick();
	w.tick(AWAY_MS);
	assert.equal(await back.tick(), true);
	assert.deepEqual(book.read("acme")[0]!.file.states.map(s => s.state), ["received"]);
	const notices = new CarNotices({ book, now: w.now, intercom: () => ic, tower: () => "sb-tower-wa",
		wrap: { ended: async () => false, logDir: w.dir }, successor: id => id });
	await notices.tick();
	w.tick(AWAY_MS);
	await notices.tick();
	assert.equal(ic.sent.length, 0, "no replay or escalation of the delivered receipt");
	await w.opened();
	const evidence = `${w.root}/red`;
	w.freeze(evidence);
	if (state === "landed") w.merged(repo(w).pushed);
	await w.train.set({ car: { head: SHA_A }, state, fields: state === "landed" ? { version: "1", commit: repo(w).pushed } : state === "returned" ? { reason: "rework needed" } : { reason: "rework needed", round: 1, evidence } });
	await notices.tick();
	assert.equal(ic.sent.length, 0, "one missed look can be a reconnect");
	w.tick(AWAY_MS);
	await notices.tick();
	w.tick(2 * AWAY_MS);
	await notices.tick();
	assert.deepEqual(noticeSatisfied(book.read("acme"), ["T-15"], state), []);
	if (state === "landed") {
		assert.deepEqual([ic.sent, readBook(w.dir, w.now()).entries.map(r => r.kind)], [[], ["milestone"]], "a landing without steps of its sender wakes nobody (car settle, 2026-12-23)");
		return;
	}
	assert.deepEqual(ic.sent.map(s => [s.to, fieldsOf(s.text)?.why]), [["sb-tower-wa", "blocked"]]);
	const text = ic.sent[0]!.text;
	for (const word of [state, "T-15", SHA_A, "rework needed", "Route rework to the main covering the topic, or open one."]) assert.ok(text.includes(word), text);
});

async function ended(state: TerminalState) {
	const { w, ic, sender } = await setup({ store: true });
	await sender.tick();
	ic.sent = [];
	const evidence = `${w.root}/red`;
	w.freeze(evidence);
	if (state === "landed") w.merged(repo(w).pushed);
	await w.train.set({ car: { head: SHA_A }, state, fields: state === "landed" ? { version: "1", commit: repo(w).pushed } : state === "returned" ? { reason: "red" } : { reason: "red", round: 1, evidence } });
	w.book.flush();
	return { w, ic, sender };
}

for (const state of ["returned", "dropped", "landed"] as const) test(`terminal notice format: ${state} already delivered passes only the notice gate; legacy lives never replay`, async () => {
	const { w, ic, sender } = await ended(state);
	const store = w.deps.store!, legacy = store.load().book as SavedBook;
	await sender.tick();
	w.book.flush();
	assert.equal(ic.sent.length, 1);
	const saved = store.load().book as SavedBook;
	for (const old of [false, true]) {
		if (old) store.save({ ...legacy, cars: legacy.cars.map(({ project, key, file, notice }) => ({ project, key, file, notice })) });
		else store.save(saved);
		for (let i = 0; i < 2; i++) {
			const book = w.cars.book = new CarBook(w.deps as never);
			await book.restored;
			assert.deepEqual(book.pending(), []);
			await w.opened();
			const views = await w.train.read("acme");
			assert.equal(noticeSatisfied(views, ["T-15"], state).length === 0, !old);
			assert.equal(currentLife(views, "web", SHA_A), undefined);
			book.flush();
		}
	}
});

test("resumed notice updates train notices only for the same life on disk", async () => {
	for (const replaced of [true, false]) {
		const { w, ic } = await ended("returned");
		const book = new CarBook(w.deps as never);
		await book.restored;
		const path = join(carsDir(w.stateDir, "acme"), carFileName("web", SHA_A));
		const notice = path.replace(/\.json$/, ".notice.json");
		if (replaced) {
			const other = JSON.parse(readFileSync(path, "utf8"));
			other.states[0].at = new Date(w.now() - 1000).toISOString();
			writeFileSync(path, JSON.stringify(other));
		}
		const before = readFileSync(path, "utf8"), prior = readFileSync(notice, "utf8");
		const status = async () => {
			let out = "";
			assert.equal(await runTrain({ sub: "notices", json: true }, { stateDir: w.stateDir, env: {}, out: t => { out += t; }, err: t => assert.fail(t) }), 0);
			return JSON.parse(out).cars[0].states.at(-1).status;
		};
		assert.equal(await status(), "pending");
		await new CarNotices({ book, now: w.now, intercom: () => ic, tower: () => "tower" }).tick();
		assert.deepEqual(ic.sent.map(s => s.to), [COORD]);
		assert.equal(readFileSync(path, "utf8"), before);
		if (replaced) assert.equal(readFileSync(notice, "utf8"), prior);
		assert.equal(await status(), replaced ? "pending" : "delivered");
	}
});

const routes = ["tower", "tower returns", "coordinator", "wrapped", "successor"] as const;
for (const state of ["returned", "dropped", "landed"] as const) for (const route of routes) {
	test(`pending terminal notice: ${state} via ${route} survives repeated restarts without restoring car authority`, async () => {
		const { w, ic } = await ended(state);
		ic.sessions = route === "coordinator" ? [{ id: COORD }] : route === "successor" ? [{ id: SUCC }] : [];
		const restart = async () => {
			w.cars.book.flush();
			const book = w.cars.book = new CarBook(w.deps as never);
			await book.restored;
			assert.deepEqual(book.read("acme"), []);
			assert.deepEqual(book.heldCars(), []);
			assert.equal(book.forwardOf(SHA_A, INTEG), undefined);
			assert.equal(book.trainOf("acme", "2026-11-06-m"), undefined);
			await w.opened(); // the tower independently took the train back
			return new CarNotices({ book, now: w.now, intercom: () => ic, tower: () => "sb-tower-wa",
				wrap: { ended: async () => route === "wrapped", logDir: w.dir }, successor: id => route === "successor" ? SUCC : id });
		};
		await restart();
		const notices = await restart();
		const gate = async () => noticeSatisfied(await w.train.read("acme"), ["T-15"], state);
		assert.ok((await gate()).length);
		if (route === "tower returns") ic.answers.push({ delivered: false, reason: "offline" });
		await notices.tick();
		w.tick(AWAY_MS);
		await notices.tick();
		// Nobody is left who must act on a landing: the logbook has it, and the tower is not woken.
		const milestone = state === "landed" && route !== "coordinator" && route !== "successor";
		if (route === "tower returns" && !milestone) {
			assert.ok((await gate()).length);
			w.tick(2 * AWAY_MS);
			await notices.tick();
		}
		const target = route === "coordinator" ? COORD : route === "successor" ? SUCC : "sb-tower-wa";
		const expected = milestone ? [] : route === "tower returns" ? [target, target] : [target];
		assert.deepEqual(ic.sent.map(s => s.to), expected);
		assert.ok(ic.sent.every(s => s.text.includes(state)));
		for (let i = 0; i < 3; i++) {
			assert.deepEqual(await gate(), []);
			const views = await w.train.read("acme");
			assert.ok(noticeSatisfied(views, ["T-15"], state === "landed" ? "returned" : "landed").length);
			assert.equal(currentLife(views, "web", SHA_A), undefined);
			assert.ok(receivedTold(views, { app: "web", head: SHA_A, ticket: "T-15" }).length);
			assert.ok(!views.some(v => v.file.states.some(s => s.state === "landed" || s.state === "dropped")));
			const again = await restart();
			ic.sessions = [{ id: COORD }];
			await again.tick(); w.tick(AWAY_MS); await again.tick();
		}
		assert.deepEqual(ic.sent.map(s => s.to), expected);
		assert.equal(readBook(w.dir, w.now()).entries.length, milestone ? 1 : 0);
	});
}

test("tower retry: reconnect polling cannot postpone the ten-minute retry after a restart", async () => {
	const { w, ic, sender } = await ended("dropped");
	ic.sessions = [];
	ic.fallback = { delivered: false, reason: "offline" };
	await sender.tick();
	for (let i = 0; i < 10; i++) { w.tick(600_000); await sender.tick(); }
	assert.equal(ic.sent.length, 10);
	w.book.flush();
	const book = new CarBook(w.deps as never);
	await book.restored;
	const again = new CarNotices({ book, now: w.now, intercom: () => ic, tower: () => "sb-tower-wa" });
	ic.fallback = { delivered: true, delivery: "socket_delivered" };
	await again.tick();
	for (let i = 1; i < 120; i++) { w.tick(5000); await again.tick(); }
	assert.equal(ic.sent.length, 10);
	w.tick(5000); await again.tick();
	assert.equal(ic.sent.length, 11);
	assert.deepEqual(book.pending(), []);
});

test("tower retry: ten refusals slow retries to ten minutes without exhausting them or reusing ids", async () => {
	const { w, ic } = await ended("returned");
	const notices = new CarNotices({ book: w.book, now: w.now, intercom: () => ic, tower: () => "sb-tower-wa", wrap: { ended: async () => true, logDir: w.dir } });
	ic.fallback = { delivered: false, reason: "offline" };
	for (let i = 0; i < 10; i++) { await notices.tick(); if (i < 9) w.tick(AWAY_MS); }
	assert.equal(ic.sent.length, 10);
	for (let i = 10; i < 70; i++) {
		w.tick(600_000 - 1); await notices.tick();
		assert.equal(ic.sent.length, i);
		w.tick(1); await notices.tick();
		assert.equal(ic.sent.length, i + 1);
	}
	ic.fallback = { delivered: true, delivery: "socket_delivered" };
	w.tick(600_000); await notices.tick(); w.tick(600_000); await notices.tick();
	assert.equal(new Set(ic.sent.map(s => s.messageId)).size, 71);
	const view = w.book.read("acme")[0]!;
	assert.deepEqual(validateNoticeRecord(view.notice), []);
	assert.ok(view.notice!.states.returned!.tower!.length <= 10);
	assert.deepEqual(noticeSatisfied([view], ["T-15"], "returned"), []);
});

test("a wrapped successor sends a predecessor's return straight to the tower", async () => {
	const { w, ic, sender } = await setup({ wrapped: async id => id === SUCC, successor: id => id === COORD ? SUCC : id });
	await sender.tick(); ic.sessions = []; ic.sent = [];
	await w.train.set({ car: { head: SHA_A }, state: "returned", fields: { reason: "rework" } });
	await sender.tick();
	assert.deepEqual(ic.sent.map(s => [s.to, fieldsOf(s.text)?.why]), [["sb-tower-wa", "blocked"]]);
});

test("one message per (car, state), to the coordinator's session id, under a car_notice header that names the session that set the state; the broker's socket_delivered is recorded as delivered", async () => {
	const { w, ic, sender, status } = await setup();
	await sender.tick();
	assert.equal(ic.sent.length, 1);
	const sent = ic.sent[0]!;
	assert.equal(sent.to, COORD, "addressed by session id");
	const fields = fieldsOf(sent.text)!;
	assert.deepEqual([fields.from, fields.id, fields.role, fields.kind, fields.scope, fields.reply], ["integ acme", INTEG, "main", "car_notice", "session", "none"]);
	assert.match(sent.text, /\] received: your car T-15 \(a{12}\) rides train 1106m; it departs next train\. Complete the car todo with this receipt as evidence only if landing was its last step\..*boss_wrap.*car and head\.$/); // the next step comes with the notice (docs/specs/2026-11-26-just-in-time-prompts.md)
	const view = w.book.read("acme")[0]!;
	assert.equal(status().kind, "delivered");
	assert.equal(view.notice!.states.received!.attempts.length, 1);
	assert.deepEqual(view.notice!.states.received!.attempts[0]!.outcome, "delivered");
	assert.ok(view.notice!.states.received!.id, "the message id is kept");
	await sender.tick();
	w.tick(10 * 60 * SECOND);
	await sender.tick();
	assert.equal(ic.sent.length, 1, "told once, then never again");
});

test("a coordinator that is a subagent session is reached by the id the slip named, never by a name", async () => {
	const { w, ic, sender } = await setup();
	ic.sessions = [{ id: COORD, name: "subagent-chat-4f2a" }, { id: "sb-tower-wa" }];
	await sender.tick();
	assert.equal(ic.to(COORD).length, 1);
	assert.ok(ic.sent.every((s) => s.to === COORD || s.to === "sb-tower-wa"));
	assert.ok(!ic.sent.some((s) => s.to === "subagent-chat-4f2a" || s.to === "docs-main"));
	void w;
});

test("queued, a failure, and an unknown outcome are not delivered: tried again at 30 s, 2 min and 5 min, then the tower is told once and the wait ends (escalated)", async () => {
	const { w, ic, sender, status } = await returned();
	ic.answers = [{ delivered: true, delivery: "queued" }, { delivered: false, delivery: "failed", reason: "session gone" }, { delivered: false, delivery: "unknown", reason: "no answer" }, { delivered: true, delivery: "queued" }];
	await sender.tick();
	assert.equal(ic.to(COORD).length, 1);
	assert.deepEqual(status(), { kind: "pending", attempts: 1, last: "queued" });
	w.tick(29 * SECOND);
	await sender.tick();
	assert.equal(ic.to(COORD).length, 1, "not before 30 s");
	w.tick(SECOND);
	await sender.tick();
	assert.equal(ic.to(COORD).length, 2);
	assert.deepEqual(status(), { kind: "pending", attempts: 2, last: "session gone" });
	w.tick(119 * SECOND);
	await sender.tick();
	assert.equal(ic.to(COORD).length, 2, "not before 2 min");
	w.tick(SECOND);
	await sender.tick();
	assert.equal(ic.to(COORD).length, 3);
	assert.equal(ic.to("sb-tower-wa").length, 0, "the tower is told after the last retry, not before");
	w.tick(300 * SECOND);
	await sender.tick();
	assert.equal(ic.to(COORD).length, 4, "the third retry, at 5 min");
	const tower = ic.to("sb-tower-wa");
	assert.equal(tower.length, 1, "one blocked call");
	const fields = fieldsOf(tower[0]!.text)!;
	assert.deepEqual([fields.kind, fields.why, fields.reply, fields.from, fields.id], ["call_tower", "blocked", "none", "train 1106m", "sess-train-1"]);
	assert.match(tower[0]!.text, /car T-15 is returned \(acme\/web\) and its coordinator sess-coord-1 could not be told: 4 sends were not delivered \(last: queued\)\. The notice: returned: your car T-15/);
	assert.match(tower[0]!.text, /\. Rework the car, then send a new car slip\.$/, "the tower relays the notice with its next step (RV-F002)");
	assert.equal(status().kind, "escalated");
	assert.deepEqual(noticeSatisfied([w.book.read("acme")[0]!], ["T-15"], "returned"), []);
	w.tick(3600 * SECOND);
	await sender.tick();
	assert.equal(ic.to(COORD).length, 4, "no fifth send");
	assert.equal(ic.to("sb-tower-wa").length, 1, "and no second blocked");
});

test("a coordinator that is not live: one blocked to the tower naming the car, the state and the coordinator's id; escalated is recorded; coming back live it still gets the notice, once", async () => {
	const { w, ic, sender, status } = await returned();
	ic.sessions = [{ id: "sb-tower-wa" }];
	await sender.tick();
	assert.equal(ic.to(COORD).length, 0, "nothing sent to a session that is not there");
	assert.equal(ic.to("sb-tower-wa").length, 0, "B6: one look that misses the coordinator (a broker reconnect, load) tells the tower nothing");
	w.tick(30 * SECOND);
	await sender.tick();
	const tower = ic.to("sb-tower-wa");
	assert.equal(tower.length, 1);
	assert.match(tower[0]!.text, /car T-15 is returned \(acme\/web\) and its coordinator sess-coord-1 could not be told: coordinator sess-coord-1 is not live/);
	assert.equal(status().kind, "escalated");
	for (let i = 0; i < 5; i++) (w.tick(60 * SECOND), await sender.tick());
	assert.equal(ic.to("sb-tower-wa").length, 1, "once");
	assert.equal(ic.to(COORD).length, 0);
	ic.sessions = [{ id: COORD }, { id: "sb-tower-wa" }];
	w.tick(10 * 60 * SECOND);
	await sender.tick();
	assert.equal(ic.to(COORD).length, 1);
	assert.deepEqual(w.book.read("acme")[0]!.notice!.states.returned!.deliveredAt !== undefined, true);
	assert.equal(status().kind, "delivered");
	await sender.tick();
	assert.equal(ic.to(COORD).length, 1, "once");
});

// Tower direct, Phase 3 (docs/specs/2026-12-02-tower-direct.md §3, 3.3): a coordinator that cannot be told, whose work went on to a live successor (a rotation or a handover), has the notice sent there by code; the tower hears it only when there is none.
const SUCC = "sess-succ-1";
test("a coordinator that is not live, whose work a live successor took over: the notice goes to the successor by code, delivered, and the tower hears nothing", async () => {
	const { w, ic, sender, status } = await setup({ successor: (id) => (id === COORD ? SUCC : id), direct: () => true });
	ic.sessions = [{ id: SUCC }, { id: "sb-tower-wa" }];
	await sender.tick();
	w.tick(30 * SECOND);
	await sender.tick();
	assert.equal(ic.to("sb-tower-wa").length, 0, "no blocked to the tower");
	const sent = ic.to(SUCC);
	assert.equal(sent.length, 1);
	const fields = fieldsOf(sent[0]!.text)!;
	assert.deepEqual([fields.kind, fields.from, fields.id], ["car_notice", "integ acme", INTEG]);
	assert.match(sent[0]!.text, /sb: a car notice for coordinator sess-coord-1, whose work you took over: received: your car T-15/);
	assert.equal(status().kind, "delivered");
	for (let i = 0; i < 3; i++) (w.tick(60 * SECOND), await sender.tick());
	assert.equal(ic.to(SUCC).length, 1, "once");
	assert.equal(ic.to("sb-tower-wa").length, 0);
});

test("a successor that does not take the notice, or the direct path off for slips, leaves the notice to the tower as before", async () => {
	const failing = await returned({ successor: (id) => (id === COORD ? SUCC : id), direct: () => true });
	failing.ic.sessions = [{ id: SUCC }, { id: "sb-tower-wa" }];
	failing.ic.answers = [{ delivered: false, delivery: "failed", reason: "gone" }];
	await failing.sender.tick();
	failing.w.tick(30 * SECOND);
	await failing.sender.tick();
	assert.equal(failing.ic.to(SUCC).length, 1);
	assert.equal(failing.ic.to("sb-tower-wa").length, 1, "the tower is told");
	assert.match(failing.ic.to("sb-tower-wa")[0]!.text, /could not be told: coordinator sess-coord-1 is not live; its successor sess-succ-1 did not take it \(gone\)/);
	assert.equal(failing.status().kind, "escalated");
	const off = await returned({ successor: (id) => (id === COORD ? SUCC : id), direct: () => false });
	off.ic.sessions = [{ id: SUCC }, { id: "sb-tower-wa" }];
	await off.sender.tick();
	off.w.tick(30 * SECOND);
	await off.sender.tick();
	assert.equal(off.ic.to(SUCC).length, 0);
	assert.equal(off.ic.to("sb-tower-wa").length, 1);
});

test("the broker cannot be asked: nothing is recorded and nothing is escalated; a tower that does not take the call is asked again 30 s later", async () => {
	const { w, ic, sender, status } = await returned();
	ic.listing = new Error("not connected");
	await sender.tick();
	assert.deepEqual([ic.sent.length, status()], [0, { kind: "pending", attempts: 0 }]);
	ic.listing = undefined;
	ic.sessions = [{ id: "sb-tower-wa" }];
	ic.answers = [{ delivered: false, delivery: "failed", reason: "tower busy" }];
	await sender.tick();
	assert.equal(ic.to("sb-tower-wa").length, 0, "B6: the first not-live look escalates nothing");
	w.tick(30 * SECOND);
	await sender.tick();
	assert.equal(ic.to("sb-tower-wa").length, 1);
	assert.equal(status().kind, "pending", "not escalated until the tower has the call");
	w.tick(10 * SECOND);
	await sender.tick();
	assert.equal(ic.to("sb-tower-wa").length, 1);
	w.tick(50 * SECOND); // the next look of the away back-off (30 s, then 60 s)
	await sender.tick();
	assert.equal(ic.to("sb-tower-wa").length, 2);
	assert.equal(status().kind, "escalated");
});

test("a receipt whose sender is away wakes nobody: no gate waits for it any more, and a sender that comes back still hears it, once (car settle, 2026-12-23)", async () => {
	const { w, ic, sender, status } = await setup();
	ic.sessions = [{ id: "sb-tower-wa" }];
	await sender.tick();
	assert.equal(status().kind, "pending", "one look that misses it says nothing");
	for (let i = 0; i < 5; i++) (w.tick(60 * SECOND), await sender.tick());
	assert.deepEqual([ic.sent, status().kind, receivedTold(w.book.read("acme"), { app: "web", head: SHA_A, ticket: "T-15" })], [[], "recorded", []]);
	ic.sessions = [{ id: COORD }];
	for (let i = 0; i < 3; i++) (w.tick(10 * 60 * SECOND), await sender.tick());
	assert.deepEqual([ic.sent.map((s) => s.to), status().kind], [[COORD], "delivered"]);
});

test("B6: a retry after an unknown or queued outcome reuses the message id, so the receiver drops a copy it already has; a fresh id comes only after failed", async () => {
	const { w, ic, sender } = await setup();
	ic.answers = [{ delivered: false, delivery: "unknown", reason: "Receiver did not confirm receipt within 5000ms" }, { delivered: true, delivery: "queued" }, { delivered: false, delivery: "failed", reason: "session gone" }, { delivered: true, delivery: "socket_delivered" }];
	await sender.tick();
	for (const ms of [30, 120, 300]) (w.tick(ms * SECOND), await sender.tick());
	const ids = ic.to(COORD).map((x) => x.messageId ?? "");
	assert.equal(ids.length, 4);
	assert.ok(/^car-[0-9a-f]{12}-received-1$/.test(ids[0]!), ids[0]);
	assert.deepEqual([ids[1], ids[2]], [ids[0], ids[0]], "the same id after unknown and after queued");
	assert.equal(ids[3], ids[0]!.replace(/-1$/, "-2"), "a fresh id after failed");
});

test("B6: a coordinator missing from one look and live at the next is told, and the tower hears nothing", async () => {
	const { w, ic, sender, status } = await setup();
	ic.sessions = [{ id: "sb-tower-wa" }];
	await sender.tick();
	ic.sessions = [{ id: COORD }, { id: "sb-tower-wa" }];
	w.tick(30 * SECOND);
	await sender.tick();
	assert.equal(ic.to(COORD).length, 1);
	assert.equal(ic.to("sb-tower-wa").length, 0);
	assert.equal(status().kind, "delivered");
});

test("a server restart forgets: what the disk holds is read by nobody, nothing is sent from it, and nothing is sent from it (CR-F003)", async () => {
	const { w, ic, sender } = await setup();
	await sender.tick();
	assert.equal(ic.sent.length, 1, "delivered");
	const again = new CarBook({ ...w.deps } as never);
	const ic2 = new FakeIntercom();
	const second = new CarNotices({ book: again, now: w.now, intercom: () => ic2, tower: (ws) => `sb-tower-${ws}` });
	w.tick(3600 * SECOND);
	await second.tick();
	assert.equal(ic2.sent.length, 0, "the journal is display only: the new server sends nothing it did not set itself");
	assert.deepEqual(again.read("acme"), []);
});

test("a coordinator that stays away is looked for less and less often: listing the sessions backs off instead of running every tick for 24 h (CR-F005)", async () => {
	const { w, ic, sender } = await setup();
	ic.sessions = [{ id: "sb-tower-wa" }];
	for (let i = 0; i < 120; i++) (w.tick(5 * SECOND), await sender.tick());
	assert.ok(ic.lists <= 20, `${ic.lists} listings in ten minutes`);
	ic.sessions = [{ id: COORD }, { id: "sb-tower-wa" }];
	w.tick(15 * 60 * SECOND);
	await sender.tick();
	assert.equal(ic.to(COORD).length, 1, "a coordinator that comes back is still told, within the back-off");
});

test("an attempt is written before the send: a server that stops in the middle leaves an unknown outcome and retries, never a send nobody wrote down", async () => {
	const { w, ic, sender } = await setup();
	ic.send = async () => { throw new Error("process killed"); };
	await sender.tick();
	const record = w.book.read("acme")[0]!.notice!.states.received!;
	assert.equal(record.attempts.length, 1);
	assert.equal(record.attempts[0]!.outcome, "failed");
	assert.equal(record.deliveredAt, undefined);
	void SHA_A;
});

test("each state of a car is told on its own: landed after received is a second message, with its own record", async () => {
	const { w, ic, sender } = await setup();
	await sender.tick();
	assert.equal(ic.sent.length, 1);
	const { pushed } = repo(w);
	w.merged(pushed);
	const { rig, MANIFEST_HEADER, slipBlock } = await import("./train-guard-rig.ts").then((m) => ({ rig: m.rig, MANIFEST_HEADER: m.MANIFEST_HEADER, slipBlock: m.slipBlock }));
	const r = rig({ manifest: `${MANIFEST_HEADER}  base: develop\n${slipBlock()}\n` });
	await trainCar({ role: () => "train", train: () => ({ project: "acme", code: "2026-11-06-m" }), manifest: (c) => r.guard.manifestOf(c as never), client: w.train, home: w.root }, { car: "T-15", state: "landed", version: "1.2.0", commit: pushed }, r.ctx as never);
	await sender.tick();
	assert.equal(ic.to(COORD).length, 2);
	assert.match(ic.to(COORD)[1]!.text, new RegExp(`\\] landed in 1\\.2\\.0, your commit is ${pushed}\\. The car landed\\. Complete a car-landed todo; a deployment todo still needs deployment evidence\\.$`));
	assert.equal(fieldsOf(ic.to(COORD)[1]!.text)!.role, "train");
	assert.deepEqual(noticeSatisfied([w.book.read("acme")[0]!], ["T-15"], "landed"), []);
});

test("the message ids of a notice are the state's own: a car returned again in a new life (#14), or set again after a restart, goes out under ids the broker has not seen (it delivers no id twice)", async () => {
	const w = carWorld();
	worlds.push(w);
	const ic = new FakeIntercom();
	const senderOf = (book: CarBook) => new CarNotices({ book, now: w.now, intercom: () => ic, tower: (ws) => `sb-tower-${ws.toLowerCase()}` });
	const ctx: CarCtx = { cwd: "/", sessionManager: { getBranch: () => [forwardEntry(COORD)] } };
	// The same slip, returned with the same words each time: only the moment differs.
	const returned = (book: CarBook) => (book.noteForward({ fwd: "e".repeat(16), from: COORD, to: [INTEG], text: slipBlock() }), trainCar({ role: () => "main", train: () => undefined, manifest: () => undefined, client: w.integ, home: w.root }, { car: "T-15", state: "returned", reason: "no accept", project: "acme" }, ctx));
	const first = senderOf(w.book);
	await returned(w.book);
	await first.tick();
	w.tick(60 * SECOND);
	await returned(w.book);
	await first.tick();
	w.tick(60 * SECOND);
	const again = new CarBook({ ...w.deps } as never);
	w.cars.book = again;
	await returned(again);
	await senderOf(again).tick();
	const told = ic.to(COORD);
	assert.deepEqual(told.map((s) => s.text.replace(/^\[[^\]]*\] /, "")), Array.from({ length: 3 }, () => "returned: your car T-15 (aaaaaaaaaaaa): no accept. Rework the car, then send a new car slip."));
	assert.ok(told.every((s) => /^car-[0-9a-f]{12}-returned-1$/.test(s.messageId ?? "")), told.map((s) => s.messageId).join(" "));
	assert.equal(new Set(told.map((s) => s.messageId)).size, 3, told.map((s) => s.messageId).join(" "));
});

test("car-forward-F001: a new life that takes the car's file name while a send of the life before is in flight does not get its result: the earlier life is delivered, the tick does not throw, and each life is told once", async () => {
	const w = carWorld();
	worlds.push(w);
	const ic = new FakeIntercom();
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const send = ic.send;
	let held = true;
	ic.send = async (to, options) => { if (held) { held = false; await gate; } return send(to, options); };
	const sender = new CarNotices({ book: w.book, now: w.now, intercom: () => ic, tower: (ws) => `sb-tower-${ws.toLowerCase()}` });
	const ctx: CarCtx = { cwd: "/", sessionManager: { getBranch: () => [forwardEntry(COORD)] } };
	const returned = (reason: string) => (w.book.noteForward({ fwd: "e".repeat(16), from: COORD, to: [INTEG], text: slipBlock() }), trainCar({ role: () => "main", train: () => undefined, manifest: () => undefined, client: w.integ, home: w.root }, { car: "T-15", state: "returned", reason, project: "acme" }, ctx));
	await returned("no accept");
	const tick = sender.tick();
	// The first send waits at the broker; meanwhile the coordinator sends the head again and the integrator returns it in a new life.
	await new Promise((r) => setImmediate(r));
	w.tick(60 * SECOND);
	await returned("the review is missing");
	release();
	await tick;
	const lives = w.book.read("acme");
	const of = (reason: string) => lives.find((v) => v.file.states[0]!.reason === reason)!;
	assert.equal(noticeStatus(of("no accept").notice, "returned").kind, "delivered", "the result lands on the life it was sent for");
	assert.notEqual(noticeStatus(of("the review is missing").notice, "returned").kind, "delivered");
	await sender.tick();
	w.tick(10 * 60 * SECOND);
	await sender.tick();
	assert.deepEqual(ic.to(COORD).map((s) => s.text.replace(/^\[[^\]]*\] /, "")), ["returned: your car T-15 (aaaaaaaaaaaa): no accept. Rework the car, then send a new car slip.", "returned: your car T-15 (aaaaaaaaaaaa): the review is missing. Rework the car, then send a new car slip."], "each life told once");
});
