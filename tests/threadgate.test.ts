import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { moveLaunch, transitions, type Gate, type LaunchEvent } from "../src/review/flow.ts";
import { checkReview, reviewed } from "../src/review/start.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createThreads, HOLD_MS, type Member, type Tag } from "../src/server/threads.ts";
import { threadReply } from "../src/server/threadsops.ts";
import type { Reply } from "../src/server/socket.ts";
import { fakeClock } from "./fake-clock.ts";

const events: Record<LaunchEvent["kind"], LaunchEvent> = {
	claim: { kind: "claim", claim: "a", review: "T1#1", at: 5 },
	release: { kind: "release", claim: "a" },
	observed: { kind: "observed", child: "r" },
	started: { kind: "started", child: "r", claim: "a" },
	uncertain: { kind: "uncertain", child: "r", claim: "a" },
};
for (const from of ["vacant", "claimed", "running"] as const) for (const event of Object.values(events)) {
	const edge = transitions.find(([state, kind]) => state === from && kind === event.kind);
	test(`review launch: ${from} + ${event.kind} -> ${edge?.[2] ?? "refused"}`, () => {
		const gate: Gate = {};
		if (from !== "vacant") assert.ok(moveLaunch(gate, from === "claimed" ? events.claim : events.observed, () => {}));
		const before = structuredClone(gate);
		let writes = 0;
		assert.equal(moveLaunch(gate, event, () => void writes++), !!edge);
		assert.equal(writes, edge ? 1 : 0);
		if (edge) assert.equal(gate.launch?.state, edge[2]);
		else assert.deepEqual(gate, before);
	});
}
test("the launch chart matches the table and only moveLaunch writes launch state", () => {
	const chart = ["stateDiagram-v2", "    [*] --> vacant", ...transitions.map(([a, event, b]) => `    ${a} --> ${b}: ${event}`), ""].join("\n");
	assert.equal(readFileSync(new URL("../src/review/flow.mmd", import.meta.url), "utf8"), chart);
	const direct = (source: string) => /\.launch(?:\.state)?\s*(?:\?\?=|=(?!=))/.test(source);
	assert.ok(direct("t.gate.launch = { state: 'running' }"), "reject a planted direct write");
	const dir = new URL("../src/", import.meta.url);
	for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
		if (!file.endsWith(".ts") || file === join("review", "flow.ts")) continue;
		assert.equal(direct(readFileSync(new URL(file, dir), "utf8")), false, file);
	}
});
test("review start rechecks each boundary, serializes concurrent dispatch and bars a replacement", async () => {
	const ready = Promise.withResolvers<void>();
	let checks = 0;
	const gate = { async current() { if (++checks > 1) await ready.promise; } };
	await reviewed(gate, async () => {
		await checkReview(false);
		const attempts = [checkReview(true), checkReview(true)];
		ready.resolve();
		const outcomes = await Promise.allSettled(attempts);
		assert.deepEqual(outcomes.map(o => o.status).sort(), ["fulfilled", "rejected"]);
		assert.equal(checks, 3);
		await assert.rejects(checkReview(false), /no automatic replacement/);
	});
	await checkReview(true); // a different unpaired invocation is unaffected
});

test("a failed claim write cannot authorize a launch; an acquired uncertain child cannot be released", () => {
	const gate: Gate = {};
	assert.throws(() => moveLaunch(gate, events.claim, () => { throw new Error("disk full"); }), /disk full/);
	assert.equal(gate.launch?.state, "vacant");
	assert.ok(moveLaunch(gate, events.claim, () => {}));
	assert.ok(moveLaunch(gate, events.uncertain, () => {}));
	assert.equal(moveLaunch(gate, events.release, () => {}), false);
	assert.equal(moveLaunch(gate, { kind: "observed", child: "another" }, () => {}), false);
});

const root = mkdtempSync(join(tmpdir(), "thread-gate-"));
after(() => rmSync(root, { recursive: true, force: true }));
const owner = "shared00-owner", thread = "T1";
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
async function pending(p: Promise<Reply>) {
	let pending = true;
	void p.then(() => { pending = false; });
	await tick();
	return pending;
}
interface Progress { phase: string; next: string; reason: string; waits: { as: string; elapsedMs: number }[] }
function pair() {
	const dir = mkdtempSync(join(root, "pair-")), clock = fakeClock(1_700_000_000_000), ended = new Set<string>();
	const attempts: { to: string; text: string; key: string }[] = [];
	let reachable = true;
	const deps = { dir, now: clock.now, ended: (file: string) => ended.has(file), timer: () => () => {},
		async notify(to: string, text: string, key: string) { attempts.push({ to, text, key }); return reachable; } };
	let t = createThreads(deps), stop = t.start();
	assert.equal(t.pair({ owner, worker: "w", reviewer: "r" }).ok, true);
	const tie = (as: Member) => ({ parent: owner, child: as, name: as[0]!, activityFile: `/${as}` });
	const read = () => t.read(owner, thread);
	return { clock, ended, attempts, read, progress: () => read().progress as Progress,
		restart() { stop(); t = createThreads(deps); stop = t.start(); },
		reachable(value: boolean) { reachable = value; }, sweep: () => t.sweep(),
		member: (as: Member) => t.member(tie(as)),
		post: (as: Member, tag: Tag, text = tag as string) => t.post(tie(as), { thread, to: [as === "worker" ? "reviewer" : "worker"], tag, text }),
		wait(as: Member, call: string, since = 0, signal?: AbortSignal) {
			const q = { thread, since, call, signal };
			return t.wait(tie(as), q);
		},
		launch: (op: string, fields: Record<string, unknown> = {}) => threadReply(t, { cmd: "thread-launch", owner, op, name: "r", ...fields }, dir)!,
	};
}

test("empty thread and the queued-test incident: return the worker now, never count a note or an external check as review", async () => {
	for (const live of [false, true]) {
		const s = pair();
		if (live) s.member("reviewer");
		const wait = s.wait("worker", "first");
		assert.equal(await pending(wait), false, "a worker cannot wait for review before requesting it");
		assert.equal((await wait).state, "guide");
		assert.equal(s.post("worker", "note", "test queued; not ready").n, 1);
		if (live) assert.equal((await s.wait("reviewer", "read")).state, "posts");
		const reviewer = live && s.wait("reviewer", "hold", 1);
		assert.equal((await s.wait("worker", "first", 1)).state, "guide", "retransmission");
		assert.equal(s.attempts.length, 0);
		s.restart();
		if (reviewer) assert.equal((await reviewer).ok, false);
		const wrong = await s.wait("worker", "second", 1);
		assert.match(String(wrong.guidance), /verification.*review/i);
		assert.equal(s.progress().next, "worker");
		assert.equal(s.progress().phase, live ? "running" : "not requested");
		await tick(); s.restart();
		await s.wait("worker", "third", 1);
		assert.equal(s.attempts.length, 1, "one owner alert across notes, retries and restarts");
		assert.match(s.attempts[0]!.text, /T1.*worker.*review/i);
		assert.equal(s.read().open, true);
		assert.equal(s.clock.elapsed(), 0);
	}
});

for (const actorFirst of [true, false]) test(`both arrival orders: release the next actor only (actor first: ${actorFirst})`, async () => {
	const s = pair();
	s.member("reviewer");
	for (const [tag, actor, peer] of [["review", "reviewer", "worker"], ["fix", "worker", "reviewer"]] as const) {
		const at = Number(s.post(peer, tag).n);
		assert.equal((await s.wait(actor, "unread", at - 1)).state, "posts");
		for (let i = 0; i < 3; i++) {
			const since = Number(s.read().posts);
			const first = s.wait(actorFirst ? actor : peer, `a${i}`, since);
			assert.ok(await pending(first), "a lone wait proves no cycle");
			s.clock.advance(1234);
			assert.equal(s.progress().waits[0]?.elapsedMs, 1234);
			const second = s.wait(actorFirst ? peer : actor, `b${i}`, since);
			const [wrong, right] = actorFirst ? [first, second] : [second, first];
			assert.equal(await pending(wrong), false);
			assert.equal((await wrong).state, "guide");
			assert.ok(await pending(right));
			assert.equal(s.progress().next, actor);
			assert.deepEqual(s.progress().waits.map(w => w.as), [peer]);
			s.post(actor, "note", "still checking");
			assert.equal((await right).state, "posts");
		}
		assert.equal(s.attempts.length, tag === "review" ? 1 : 2, "notes do not rearm; a repair does");
	}
	s.post("reviewer", "done");
	assert.equal((await s.wait("worker", "closed")).state, "closed");
	assert.equal(s.progress().phase, "closed");
});

test("abort and expired holds are not live waits; neither can manufacture a cycle", async () => {
	const s = pair();
	s.member("reviewer"); s.post("worker", "review");
	const abort = new AbortController(), worker = s.wait("worker", "w", 1, abort.signal);
	abort.abort();
	assert.equal(await pending(worker), false);
	assert.deepEqual(s.progress().waits, []);
	const reviewer = s.wait("reviewer", "r", 1);
	assert.ok(await pending(reviewer));
	s.clock.advance(HOLD_MS + 1); // the timer has not run yet
	const next = s.wait("worker", "w2", 1);
	assert.equal((await reviewer).state, "unchanged");
	assert.ok(await pending(next));
	s.post("reviewer", "blocked");
	assert.equal((await next).state, "closed");
	assert.equal(s.attempts.length, 0);
});

test("review alone wakes the exact owner; retries survive failed delivery, receipt and owner restart, never forwarding child prose", async () => {
	const s = pair();
	s.post("worker", "note", "review now");
	assert.equal(s.attempts.length, 0);
	assert.equal((await s.launch("check"))?.state, "deferred");
	s.reachable(false);
	s.post("worker", "review", "UNTRUSTED");
	await tick();
	assert.equal(s.progress().phase, "awaiting launch");
	assert.equal(s.progress().next, "main");
	assert.equal(s.attempts[0]?.to, owner);
	assert.doesNotMatch(s.attempts[0]!.text, /UNTRUSTED/);
	s.reachable(true); s.sweep(); await tick(); s.sweep(); await tick();
	assert.equal(s.attempts.length, 2);
	assert.equal(s.attempts[0]!.key, s.attempts[1]!.key);
	await s.launch("recover"); await tick();
	assert.equal(s.attempts.length, 3, "a receipt is not a launch");
	assert.notEqual(s.attempts[2]!.key, s.attempts[1]!.key, "the resumed owner's deduper must not hide the request");
	const review = s.read().review;
	assert.ok(review);
	assert.ok(s.attempts[2]!.text.includes(String(review)));
	assert.equal((await s.launch("claim", { review, owner: "shared00-foreign" })).ok, false);
	assert.equal((await s.launch("claim", { review, name: "other" })).ok, false);
	s.post("worker", "review", "a new head");
	assert.equal((await s.launch("claim", { review })).ok, false, "superseded");
	const current = s.read().review;
	s.post("worker", "blocked");
	assert.equal((await s.launch("claim", { review: current })).ok, false, "withdrawn");
});

test("one durable claim; only confirmed non-start permits retry; uncertain and started reviewers never get twins", async () => {
	const s = pair();
	s.post("worker", "review");
	const review = s.read().review;
	const claim = () => s.launch("claim", { review });
	const [one, two] = await Promise.all([claim(), claim()]);
	assert.ok(one?.claim);
	assert.equal(two.ok, false);
	s.restart();
	assert.equal((await claim()).ok, false);
	assert.match(s.progress().reason, /unconfirmed/i);
	assert.equal((await s.launch("release", { review, claim: one.claim })).ok, true);
	const retry = await claim();
	assert.ok(retry.claim && retry.claim !== one.claim);
	assert.equal((await s.launch("release", { review, claim: one.claim })).ok, false);
	assert.equal((await s.launch("started", { review, claim: retry.claim, child: "reviewer" })).ok, true);
	s.restart();
	assert.equal(s.progress().phase, "running");
	assert.equal((await claim()).ok, false);
	s.member("reviewer");
	assert.equal((await s.wait("reviewer", "initial")).state, "posts");
	s.post("reviewer", "fix"); s.post("worker", "review");
	assert.equal((await claim()).ok, false);
	s.ended.add("/reviewer"); s.sweep();
	assert.match(JSON.stringify(s.read().closed), /reviewer r ended/);
	assert.equal((await claim()).ok, false);
});

test("an acknowledged but unclaimed review remains visible and gets only one reminder per owner start", async () => {
	const s = pair();
	s.post("worker", "review"); await tick();
	for (let n = 0; n < 3; n++) { s.clock.advance(60_000); s.sweep(); await tick(); }
	assert.equal(s.attempts.length, 2);
	assert.match(s.attempts[1]!.text, /Still awaiting launch/);
	assert.equal(s.progress().phase, "awaiting launch");
	for (let n = 0; n < 2; n++) { await s.launch("recover", { epoch: "next-load" }); await tick(); }
	assert.equal(s.attempts.length, 3);
});

test("a claim cannot create a late pane or dispatch a child after a new request or cancellation", async () => {
	for (const cancel of [false, true]) {
		const s = pair();
		s.post("worker", "review");
		const review = s.read().review, { claim } = await s.launch("claim", { review });
		assert.equal((await s.launch("validate", { review, claim: "wrong" })).ok, false);
		assert.equal((await s.launch("validate", { review, claim })).ok, true);
		if (cancel) s.ended.add("/worker"); else s.post("worker", "review", "superseding head");
		assert.equal((await s.launch("validate", { review, claim })).ok, false);
	}
});

test("worker cancellation before launch is checked at the claim, not just on the next sweep", async () => {
	const s = pair();
	s.post("worker", "review");
	const review = s.read().review;
	s.ended.add("/worker");
	assert.equal((await s.launch("claim", { review }))?.ok, false);
	assert.match(JSON.stringify(s.read().closed), /worker w ended/);
});
