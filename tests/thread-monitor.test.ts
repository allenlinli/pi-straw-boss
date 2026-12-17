import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import loopMonitor from "pi-loop-monitor";
import { REQUEST_MS, WAIT_MAX_MS, type HoldPollDeps } from "../src/holdpoll.ts";
import { createThreads, HOLD_MS, type Member, type Tag } from "../src/server/threads.ts";
import { registerThreadTools } from "../src/threadtools.ts";
import { fakeClock } from "./fake-clock.ts";
import { fakePi } from "./host-fake.ts";

// The real thread server and its timers on the child's clock. No socket, Herdr or detached sb server.
const thread = "T1", owner = "owner", quiet = 300_000;
interface Result { content: { text: string }[]; details: Record<string, unknown> }
const text = (r: Result) => r.content[0]!.text;
const tie = (as: Member) => ({ parent: owner, child: as, name: as, activityFile: `/${as}` });
function pair() {
	const clock = fakeClock(1_700_000_000_000), dir = mkdtempSync(join(tmpdir(), "review-")), notices: string[] = [], ledger: unknown[] = [];
	const t = createThreads({ dir, now: clock.now, ended: () => false,
		timer(ms, fn) {
			let live = true;
			clock.at(clock.elapsed() + ms, () => { if (live) fn(); });
			return () => { live = false; };
		},
		async notify(_owner, message) { notices.push(message); return true; }, note: e => ledger.push(e),
	});
	assert.ok(t.pair({ owner, worker: "worker", reviewer: "reviewer" }).ok);
	for (const as of ["worker", "reviewer"] as const) assert.ok(t.member(tie(as)).member);
	const post = (as: Member, tag: Tag) => t.post(tie(as), { thread, tag, to: [as === "worker" ? "reviewer" : "worker"], text: tag });
	const read = () => t.read(owner, thread);
	async function child(as: Member, options: { provider?: boolean; waitMs?: number; call?: HoldPollDeps["call"] } = {}) {
		const f = fakePi("paired"), events = createEventBus(), calls: Record<string, unknown>[] = [];
		let busy = false, pending = false, next = 0;
		const ctx = Object.assign(f.ctx, { isIdle: () => !busy, hasPendingMessages: () => pending });
		ctx.sessionManager.getSessionId = () => dir.split(/[\\/]/).at(-1)!;
		Object.assign(f.pi, { events });
		if (options.provider) loopMonitor(f.pi);
		const hooks = { duringHold: async () => {}, duringPreview: () => {}, sleep: clock.sleep };
		registerThreadTools(f.pi, { PI_SUBAGENT_SESSION: dir, PI_SUBAGENT_ID: as, PI_SUBAGENT_ACTIVITY_FILE: tie(as).activityFile }, {
			now: clock.now, sleep: ms => hooks.sleep(ms), waitMs: options.waitMs,
			async call(q, timeout, signal) {
				if (q.cmd === "thread-member") return t.member(tie(as));
				assert.equal(q.cmd, "thread-wait");
				calls.push(q);
				if (options.call) return options.call(q, timeout, signal);
				const deadline = new AbortController();
				const result = t.wait(tie(as), { thread, ...q, signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal });
				if (q.preview) hooks.duringPreview();
				else {
					let holding = true;
					void result.then(() => { holding = false; });
					await hooks.duringHold();
					if (!holding) return result;
					clock.advance(Math.min(timeout, HOLD_MS));
					if (timeout < HOLD_MS) { deadline.abort(); return; }
				}
				return result;
			},
		});
		const start = async () => { busy = true; await f.emit("before_agent_start"); await f.emit("agent_start"); };
		const settle = async () => { busy = false; await f.emit("agent_end"); await f.emit("agent_settled"); };
		await f.emit("session_start"); await start();
		const run = (name: string, args: object, signal?: AbortSignal) => f.tools.find(r => r.name === name)!.tool!.execute(String(++next), args, signal, undefined, ctx) as Promise<Result>;
		const emit = (kind: string, monitorId = "1", extra: object = {}) => events.emit(`monitor:${kind}`, { monitorId, ...extra });
		return { ...f, emitMonitor: emit, events, calls, hooks, start, settle, run, setPending: (value: boolean) => { pending = value; },
			wait: (signal?: AbortSignal) => run("thread_wait", { thread }, signal),
			finish: (id = "1") => emit("finished", id, { status: "completed", exitCode: 0 }),
		};
	}
	return { t, clock, post, read, child, notices, ledger };
}

// pi-loop-monitor uses a real shell and queues its own onDone until agent_settled. A terminal event, not that
// message, releases the tool. The note case has no hold: the process exits after guidance has already returned.
for (const tag of ["note", "review"] as const) for (const onDone of [false, true]) for (const code of [0, 7]) {
	test(`${tag}, onDone=${onDone}, exit ${code}: no wait for the ordinary notification queue`, async t => {
		const s = pair(), w = await s.child("worker", { provider: true });
		t.after(() => w.emit("session_shutdown"));
		const finished = Promise.withResolvers<void>(), fired: unknown[] = [];
		w.events.on("monitor:finished", () => finished.resolve());
		w.events.on("loop:fire", d => fired.push(d));
		w.hooks.duringHold = () => finished.promise;
		const file = `once-${tag}-${onDone}-${code}`;
		const created = await w.run("MonitorCreate", { command: `printf x >> "$TMPDIR/${file}"; exit ${code}`, ...(onDone && { onDone: "check the receipt" }) });
		assert.match(text(created), /Monitor #1 started/);
		s.post("worker", tag);
		const before = s.read(), result = await w.wait();
		await finished.promise;
		assert.equal(fired.length, Number(onDone));
		assert.deepEqual(w.sent, [], "pi still has no queued message for this busy agent");
		assert.equal(s.clock.elapsed(), tag === "note" ? 0 : HOLD_MS);
		if (tag === "note") assert.equal(result.details.state, "guide");
		else {
			assert.deepEqual(result.details.monitors, [{ monitorId: "1", status: code ? "error" : "completed", exitCode: code }]);
			assert.match(text(result), new RegExp(`Monitor #1.*${code ? "error" : "completed"}.*exit.*${code}`));
			assert.deepEqual(s.read(), before, "same turn and reviewer");
		}
		await w.settle();
		assert.equal(w.sent.length, Number(onDone));
		if (onDone) assert.match(JSON.stringify(w.sent[0]), new RegExp(`exitCode=${code}`));
		assert.equal(readFileSync(join(tmpdir(), file), "utf8"), "x");
		assert.deepEqual(s.notices, []);
		assert.equal(s.ledger.length, 1, "only thread_open");
	});
}

for (const drop of [false, true]) test(`a pruned record, lost terminal event=${drop}: never infer a result from an empty MonitorList`, async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const s = pair(), w = await s.child("worker", { provider: true });
	t.after(() => w.emit("session_shutdown"));
	const ended = Promise.withResolvers<void>(), send = w.events.emit;
	w.events.emit = (name, data) => {
		if (name === "monitor:finished") { ended.resolve(); if (drop) return; }
		send(name, data);
	};
	assert.match(text(await w.run("MonitorCreate", { command: "exit 7", timeout: 0 })), /#1 started/);
	await ended.promise;
	t.mock.timers.tick(16 * 60_000);
	s.clock.advance(16 * 60_000);
	assert.match(text(await w.run("MonitorList", {})), /No monitors/);
	s.post("worker", "review");
	const result = await w.wait();
	assert.deepEqual(result.details.monitors, [{ monitorId: "1", ...(drop ? { status: "unknown" } : { status: "error", exitCode: 7 }) }]);
	assert.deepEqual(w.calls.map(q => q.preview), [true], "one preview, no hold");
	assert.match(text(result), /original.*receipt/i);
	assert.match(text(result), /side effects/i);
	assert.match(text(result), /owner/i);
	assert.match(text(result), /do not (rerun|repeat)/i);
});

test("quiet live monitor: one reminder at the next hold, then the real exit on a later wait", async t => {
	const s = pair(), w = await s.child("worker", { provider: true });
	t.after(() => w.emit("session_shutdown"));
	const ended = Promise.withResolvers<void>();
	w.events.on("monitor:finished", () => ended.resolve());
	// Keep the real shell alive until the test releases it, without a sleep or an elapsed-time assertion.
	const path = join(tmpdir(), "release");
	execFileSync("mkfifo", [path]);
	const pipe = openSync(path, "r+");
	t.after(() => closeSync(pipe));
	const command = 'read token < "$TMPDIR/release" && test "$token" = done';
	assert.match(text(await w.run("MonitorCreate", { command, timeout: 0 })), /#1 started/);
	s.post("worker", "review");
	const reminder = await w.wait();
	assert.equal(s.clock.elapsed(), 7 * HOLD_MS);
	assert.deepEqual(reminder.details.monitors, [{ monitorId: "1", status: "unknown" }]);
	assert.match(text(reminder), /status unknown.*still be running/i);
	assert.match(text(await w.run("MonitorList", {})), /#1 \[running\]/);
	w.emitMonitor("output", "1", { line: "still alive" });
	const later = await w.wait();
	assert.equal(later.details.monitors, undefined);
	assert.equal(s.clock.elapsed(), 7 * HOLD_MS + WAIT_MAX_MS);
	writeSync(pipe, "done\n");
	await ended.promise;
	const finished = await w.wait();
	assert.deepEqual(finished.details.monitors, [{ monitorId: "1", status: "completed", exitCode: 0 }]);
	assert.equal(w.calls.at(-1)?.preview, true);
});

test("reviewer after fix: local activity resets silence, not a supplied timestamp or a queue heartbeat", async () => {
	const s = pair(), r = await s.child("reviewer"), w = await s.child("worker");
	s.post("worker", "review");
	assert.equal((await r.wait()).details.since, 1);
	s.post("reviewer", "fix");
	r.emitMonitor("started", "1", { timestamp: 0 }); w.emitMonitor("started"); w.finish();
	s.clock.at(HOLD_MS, () => r.emitMonitor("output", "1", { timestamp: 0, line: "queue heartbeat" }));
	s.clock.at(7 * HOLD_MS, () => r.emitMonitor("signal", "1", { timestamp: 9e15, outcome: { status: "passed" } }));
	const before = s.read(), reminder = await r.wait();
	assert.equal(s.clock.elapsed(), 14 * HOLD_MS);
	assert.equal(reminder.details.since, 2);
	assert.deepEqual(reminder.details.monitors, [{ monitorId: "1", status: "unknown" }]);
	assert.deepEqual(s.read(), before);
	const fix = await w.wait();
	assert.match(text(fix), /#2 reviewer fix[\s\S]*>>>[\s\S]*Monitor #1/);
	r.finish(); s.post("worker", "review");
	const reply = await r.wait();
	assert.equal(r.calls.at(-1)?.since, 2);
	assert.match(text(reply), /#3 worker review[\s\S]*>>>[\s\S]*Monitor #1/);
	assert.equal(reply.details.since, 3);
	assert.deepEqual(s.notices, []);
});

test("no known job, or regular queue output: keep waiting, even with unrelated and malformed events", async () => {
	const s = pair(), w = await s.child("worker");
	s.post("worker", "review");
	w.finish("foreign"); w.emitMonitor("signal"); w.emitMonitor("output");
	w.emitMonitor("started", "bad\nCANARY"); w.finish("bad\nCANARY");
	assert.equal((await w.wait()).details.monitors, undefined);
	assert.equal(s.clock.elapsed(), WAIT_MAX_MS);
	w.emitMonitor("started");
	w.hooks.duringHold = async () => { w.emitMonitor("output", "1", { line: "queue heartbeat" }); };
	assert.equal((await w.wait()).details.monitors, undefined);
	assert.equal(s.clock.elapsed(), 2 * WAIT_MAX_MS);
});

test("pending terminals travel with guide and close, once; stop is not exit, no command fields leak", async () => {
	const s = pair(), w = await s.child("worker");
	for (const id of ["1", "2", "3"]) w.emitMonitor("started", id, { description: "CANARY", command: "CANARY" });
	w.emitMonitor("output", "2", { line: "CANARY" });
	w.emitMonitor("finished", "1", { status: "stopped", reason: "timeout", reportedOutcome: { status: "CANARY" } });
	w.emitMonitor("finished", "2", { status: "error", reason: "CANARY", error: "CANARY", exitCode: "CANARY" });
	w.emitMonitor("finished", "3", { status: "CANARY" });
	w.finish("1");
	const guide = await w.wait();
	assert.equal(guide.details.state, "guide");
	assert.deepEqual(guide.details.monitors, [{ monitorId: "1", status: "stopped", reason: "timeout" }, { monitorId: "2", status: "error" }]);
	assert.match(text(guide), /Your turn:[\s\S]*Monitor #1.*stopped.*timeout[\s\S]*Monitor #2.*error/);
	assert.match(text(guide), /result unknown/i);
	assert.doesNotMatch(JSON.stringify(guide), /CANARY/);
	w.finish("2"); w.emitMonitor("started", "1"); w.finish("1");
	s.post("worker", "review");
	w.hooks.duringHold = async () => { w.emitMonitor("finished", "3", { status: "stopped", reason: "manual" }); s.post("reviewer", "done"); };
	const closed = await w.wait();
	assert.equal(closed.details.state, "closed");
	assert.match(text(closed), /is closed:[\s\S]*Monitor #3.*manual/);
	assert.deepEqual(closed.details.monitors, [{ monitorId: "3", status: "stopped", reason: "manual" }]);
	assert.equal((await w.wait()).details.monitors, undefined);
});

test("a job spans runs; pending notices do not. Session replacement drops jobs, notices and cursors", async () => {
	const s = pair(), w = await s.child("worker", { waitMs: HOLD_MS });
	s.post("worker", "review");
	for (const id of ["1", "2", "3"]) w.emitMonitor("started", id);
	w.finish("1"); await w.settle(); w.finish("2"); await w.start(); w.finish("3");
	assert.deepEqual((await w.wait()).details.monitors, [{ monitorId: "3", status: "completed", exitCode: 0 }]);
	for (const reason of ["new", "resume", "fork", "reload"]) {
		w.emitMonitor("started", "4"); w.finish("4"); w.emitMonitor("started", "5");
		await w.emit("session_shutdown", { reason }); await w.emit("session_start", { reason }); await w.start();
		w.finish("5"); s.clock.advance(quiet);
		assert.equal((await w.wait()).details.monitors, undefined);
		assert.equal(w.calls.at(-1)!.since, 0);
		w.emitMonitor("started"); w.finish();
		assert.deepEqual((await w.wait()).details.monitors, [{ monitorId: "1", status: "completed", exitCode: 0 }]);
	}
});

test("a pending message at entry cannot mask a monitor during the preview or a retry delay", async () => {
	for (const duringPreview of [true, false]) {
		const s = pair(), w = await s.child("worker", duringPreview ? {} : { call: async () => undefined });
		s.post("worker", "review"); w.setPending(true); w.emitMonitor("started");
		if (duringPreview) w.hooks.duringPreview = () => w.finish();
		else w.hooks.sleep = async ms => { s.clock.advance(ms); w.finish(); };
		const result = await w.wait();
		assert.equal(w.calls.length, 1);
		assert.equal(result.details.server, duringPreview ? undefined : "unreachable");
		assert.deepEqual(result.details.monitors, [{ monitorId: "1", status: "completed", exitCode: 0 }]);
	}
});

for (const waitMs of [10_000, WAIT_MAX_MS]) test(`terminal event on request timeout, allowance ${waitMs}: no second hold`, async () => {
	const s = pair(), w = await s.child("worker", { waitMs, async call(q, timeout) {
		if (q.preview) return { ok: true, state: "progress" };
		s.clock.advance(timeout); w.finish(); return;
	} });
	w.emitMonitor("started");
	const result = await w.wait();
	assert.equal(s.clock.elapsed(), Math.min(waitMs, REQUEST_MS));
	if (waitMs < REQUEST_MS) assert.match(text(result), /Nothing for you.*Call thread_wait again/);
	assert.equal(result.details.server, waitMs < REQUEST_MS ? undefined : "unreachable");
	assert.deepEqual(result.details.monitors, [{ monitorId: "1", status: "completed", exitCode: 0 }]);
});

test("aborted and refused waits keep notices for retry; a terminal supersedes a pending reminder", async () => {
	const s = pair(), stop = new AbortController();
	let attempt = 0;
	const w = await s.child("worker", { async call() {
		if (++attempt === 1) { w.finish(); stop.abort(); }
		if (attempt === 2) return { ok: false, error: "not a member" };
		return { ok: true, state: "progress" };
	} });
	w.emitMonitor("started"); w.emitMonitor("started", "2"); s.clock.advance(quiet);
	await assert.rejects(w.wait(stop.signal), /aborted/);
	await assert.rejects(w.wait(), /not a member/);
	w.finish("2");
	const got = await w.wait();
	assert.equal(w.calls.length, 3);
	assert.deepEqual(got.details.monitors, ["1", "2"].map(monitorId => ({ monitorId, status: "completed", exitCode: 0 })));
});

test("an event during a two-member wait keeps guide first and leaves the other hold live", async () => {
	const s = pair(), r = await s.child("reviewer");
	s.post("worker", "review"); await r.wait();
	const peer = s.t.wait(tie("worker"), { thread, since: 1 });
	r.emitMonitor("started");
	r.hooks.duringHold = async () => { r.finish(); };
	const guide = await r.wait();
	assert.equal(guide.details.state, "guide");
	assert.match(text(guide), /Your turn:[\s\S]*Monitor #1/);
	s.post("reviewer", "fix");
	assert.equal((await peer).state, "posts");
	assert.deepEqual(s.notices, []);
});

test("quiet reminders at preview boundaries: last local activity, once, even across clock jumps (seed 155)", async () => {
	const s = pair(), w = await s.child("worker");
	let seed = 155;
	const pick = (n: number) => Math.floor((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) * n / 2 ** 32);
	const jobs = Array.from({ length: 8 }, (_, i) => ({ id: String(i), last: 0, told: false, ended: false }));
	for (const job of jobs) w.emitMonitor("started", job.id);
	for (let i = 0; i < 64; i++) {
		s.clock.advance([-20_000, 0, 1, 30_000, 90_000, 299_999, quiet, 350_000][pick(8)]!);
		const job = jobs[pick(jobs.length)]!;
		const finished = i >= 8 && pick(5) === 0;
		const expected = [];
		if (finished) {
			w.finish(job.id);
			if (!job.ended) expected.push(`${job.id}:completed`);
			job.ended = true;
		} else {
			w.emitMonitor(pick(2) ? "output" : "signal", job.id, { timestamp: pick(1000) });
			job.last = s.clock.elapsed();
		}
		for (const j of jobs) if (!j.ended && !j.told && s.clock.elapsed() - j.last >= quiet) {
			j.told = true; expected.push(`${j.id}:unknown`);
		}
		s.post("reviewer", "note"); // an independent reason to return immediately
		const result = await w.wait();
		const got = (result.details.monitors ?? []) as { monitorId: string; status: string }[];
		assert.deepEqual(got.map(m => `${m.monitorId}:${m.status}`).sort(), expected.sort(), `seed 155, step ${i}`);
	}
});
