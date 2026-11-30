import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { noticeRows } from "../gui/towermodel.ts";
import { fileOf } from "../src/server/record.ts";
import { backoffText, INFRA_FREE, infraCause, nextBackoff, type RunFacts } from "../src/server/runinfra.ts";
import { callControl } from "../src/server/socket.ts";
import { readRun } from "../src/server/towerrunstore.ts";
import { readQueue } from "../src/server/towerstore.ts";
import { fakeClock } from "./fake-clock.ts";
import { type Running, sleep, until } from "./server-world.ts";
import { type FakeKid, TowerWorld } from "./tower-world.ts";

// Failures outside a run's work are no crashes of the tower (src/server/runinfra.ts, docs/how-it-works.md, Failures outside a run). On 2026-11-30 (load 4 to 5.5 per core) 15 runs the server could not hear
// and 3 pis that never claimed counted as crashes and held three towers and the head in ten minutes. Such a failure returns the run's events uncounted and backs the service off; only a run that began its
// work and then failed counts.

let world: TowerWorld;
beforeEach(() => void (world = new TowerWorld()));
afterEach(() => world.close());

type Reply = Record<string, unknown> & { ok: boolean; error?: string };
const ask = (r: Running, cmd: Record<string, unknown>) => callControl(r.handle.endpoint, world.record()!.secret, cmd as { cmd: string }, 15_000).then((x) => x.reply as Reply);
const log = () => readFileSync(fileOf(world.slot, "log"), "utf8");
const status = () => world.expose!.runs.status("wA")!;

const facts = (over: Partial<RunFacts> = {}): RunFacts => ({ unclaimed: false, reached: 0, loadLimit: 2, ...over });
test("the causes outside a run's work: a pi that never claimed, a run the server could not hear over the load limit, a model call that failed before any call", () => {
	assert.equal(infraCause(facts({ unclaimed: true, reached: 3 })), "unclaimed");
	assert.equal(infraCause(facts({ reached: 4, lostAtLoad: 4.1 })), "busy", "the watcher found it lost over the load limit");
	assert.equal(infraCause(facts({ reached: 4, lostAtLoad: 2 })), undefined, "lost at the load limit: the run's own");
	assert.equal(infraCause(facts({ reached: 4 })), undefined, "not found lost (it exited on its own, however long it was silent): the run's own");
	assert.equal(infraCause(facts()), undefined, "a run that only ran long to the cap counts");
	assert.equal(infraCause(facts({ modelFailed: true })), "model");
	assert.equal(infraCause(facts({ modelFailed: true, reached: 1 })), undefined, "a call reached the server: it began its work");
	assert.equal(infraCause(facts()), undefined, "a pi that exited with nothing said of its model counts");
	assert.equal(infraCause(facts({ reached: undefined, modelFailed: true })), undefined, "a run taken back after a restart is not known to have done nothing");
});

test("the backoff doubles from its first wait, at most 16 times it, and the one after five in a row counts as a crash", () => {
	let b = nextBackoff(0, "busy", 30_000);
	const waits: number[] = [];
	for (let n = 1; n <= INFRA_FREE; n++) (waits.push(b!.until), (b = n < INFRA_FREE ? nextBackoff(0, "busy", 30_000, b) : b));
	assert.deepEqual(waits, [30_000, 60_000, 120_000, 240_000, 480_000]);
	assert.equal(nextBackoff(0, "busy", 30_000, { n: INFRA_FREE, cause: "busy", until: 0 }), undefined);
	assert.match(backoffText({ n: 2, cause: "unclaimed", until: Date.now() }), /^A run failed for a reason outside its work: its pi did not claim the run in time\. Its events are kept; the next run starts at \d\d:\d\d \(2 of 5/);
});

test("the GUI says the backoff notice in the page's language: why, the next run's time, how many in a row, and what starts it now; a held tower's own retry is another notice (review F007)", () => {
	const at = Date.UTC(2026, 10, 30, 14, 5), notice = (id: string, cause: string) => ({ id, level: "warning", kind: "start", text: "A run failed for a reason outside its work: x", at: 0, retryAt: at, cause, n: 2 });
	const rows = (locale: "en" | "zh-TW") => noticeRows({ state: "standing", queued: 1, allyRuns: [], notices: [notice("backoff", "busy"), notice(`backoff-${"a".repeat(26)}`, "model")], parked: [] } as never, { locale });
	const [local, ally] = rows("en");
	assert.match(local!.text, /^A run failed for a reason outside its work \(the computer was over its load limit and the sb server did not hear the run\), so it does not count as a crash\. The queue is kept; the next run starts at \d\d:\d\d \(2 of 5 in a row\)\. A new message from you, or \/boss tower retry, starts it now\.$/);
	assert.match(ally!.text, /^An ally run of a teammate's device failed for a reason outside its work \(its model call failed before it did any work\), so it does not count as a crash\. Its messages are kept; that device's next run starts at \d\d:\d\d \(2 of 5 in a row\)\.$/);
	assert.doesNotMatch(local!.text, /Retry\b(?! starts)|held/, "no word of the held tower's retry or its button");
	const [zh] = rows("zh-TW");
	assert.match(zh!.text, /電腦負載超過上限/);
	assert.match(zh!.text, /\/boss tower retry/);
});

// --- headless runs: a pi that never claimed, a model that never answered -------------------------------------------------------------------------------------------

const headless = async () => {
	world.setFlag(true, undefined, true);
	world.runTimers = { backoff: 20 };
	const s = await world.start();
	await s.handle.ready;
	assert.equal((await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false })).ok, true);
	await until(() => world.client("sb-tower-wa"), "the tower identity");
	assert.equal((await ask(s, { cmd: "tower-event", workspace: "wA", text: "hello" })).ok, true);
	return s;
};
const kid = async (n = 1): Promise<FakeKid> => {
	await until(() => world.kids.size >= n, `headless run ${n} to spawn`);
	return [...world.kids.values()][n - 1]!;
};
const claim = async (s: Running, k: FakeKid) => {
	const got = await ask(s, { cmd: "claim", runId: k.run, pane: "", pid: k.pid, nonce: k.nonce, liveBrief: true });
	assert.equal(got.ok, true, JSON.stringify(got));
	return String(got.token);
};
const take = async (s: Running, token: string) => {
	const event = (await ask(s, { cmd: "run-poll", token, idle: true })).event as { id: string };
	assert.equal((await ask(s, { cmd: "run-taken", token, id: event.id })).ok, true);
	return event.id;
};
const ended = (k: FakeKid) => until(() => readRun(world.slot, "wA", k.run)?.endedAt, `run ${k.run} recorded as ended`);

test("five pis in a row that exit before they claim cost nothing: each backs the tower off twice as long, and the sixth counts as a crash", async () => {
	await headless();
	for (let n = 1; n <= INFRA_FREE; n++) {
		const k = await kid(n);
		k.exit(0);
		await ended(k);
		assert.equal(status().crashes, undefined, `exit ${n} is not counted`);
		const notice = status().notices.find((x) => x.id === "backoff");
		assert.match(notice?.text ?? "", new RegExp(`its pi did not claim the run in time.*\\(${n} of ${INFRA_FREE} in a row`));
	}
	assert.equal([...log().matchAll(/run-backoff .*cause=unclaimed n=(\d)/g)].map((m) => m[1]).join(","), "1,2,3,4,5");
	const sixth = await kid(INFRA_FREE + 1);
	sixth.exit(0);
	await ended(sixth);
	assert.equal(status().crashes, 1, "the sixth in a row counts");
});

test("a run whose model failed before any call of it reached the server is not counted, and its event goes back unflagged by count; one that made a call counts", async () => {
	const s = await headless();
	const first = await kid(1), t1 = await claim(s, first), id = await take(s, t1);
	first.say({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded" } });
	first.exit(1);
	await ended(first);
	assert.equal(status().crashes, undefined);
	assert.deepEqual(readQueue(world.slot, "wA").map((e) => [e.id, e.flag, e.crashes]), [[id, "crash", undefined]], "back for the next run, flagged, its count untouched");
	assert.match(log(), /run-backoff .*cause=model n=1/);
	const second = await kid(2), t2 = await claim(s, second);
	await take(s, t2);
	await ask(s, { cmd: "run-tool", token: t2, tool: "tower_list", args: {} }); // a call that reached the server, whatever it answered
	second.say({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded" } });
	second.exit(1);
	await ended(second);
	assert.equal(status().crashes, 1, "it began its work: a crash");
});

// --- pane runs: a run the server could not hear ------------------------------------------------------------------------------------------------------------------------

const from = { id: "main-1", name: "docs-main" };
/** A run that took its event and then went silent (its polls failed against a server that answered late) until the server ended it as lost, at `load` per core; its record once it is over. */
const silentRun = async (load: number) => {
	const clock = (world.runClock = fakeClock());
	world.loadPerCore = load;
	world.setFlag(true);
	const s = await world.start();
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	world.client("sb-tower-wa")!.incoming(from, { id: "m1", content: { text: "one" } });
	await until(() => world.pis.size === 1, "the run to start");
	const id = [...world.pis.keys()][0]!, pi = world.pis.get(id)!;
	await until(() => readRun(world.slot, "wA", id)?.pid, "the run's pid");
	const token = String((await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })).token);
	await take(s, token);
	// Awake time in steps shorter than `lost` (60 s in FAST_RUNS), each seen by the watcher, so no step reads as the computer asleep; no poll comes.
	for (let i = 0; i < 12 && !log().includes(`run-lost run=${id}`); i++) {
		const ticks = world.aliveCalls;
		clock.advance(25_000);
		await until(() => world.aliveCalls >= ticks + 2, "two watcher ticks", 20_000);
	}
	assert.match(log(), new RegExp(`run-lost run=${id}`));
	world.live.delete(pi.pid);
	await until(() => readRun(world.slot, "wA", id)?.outcome === "crashed", "the lost run's end");
	return { s, id, clock };
};

test("a run the server could not hear while the computer was over its load limit is not counted; its event goes back uncounted and the tower backs off", async () => {
	const { clock } = await silentRun(3);
	assert.ok(clock.elapsed() >= 180_000, "under load the server waited 60 s times 3 for a poll");
	assert.equal(status().crashes, undefined);
	assert.deepEqual(readQueue(world.slot, "wA").map((e) => [e.flag, e.crashes]), [["crash", undefined]]);
	assert.match(log(), /run-backoff .*cause=busy n=1/);
	assert.equal(status().notices.find((n) => n.id === "backoff")?.level, "warning");
});

test("a run the server could not hear at a calm load is a crash, as before", async () => {
	await silentRun(0);
	assert.equal(status().crashes, 1);
	assert.deepEqual(readQueue(world.slot, "wA").map((e) => [e.flag, e.crashes]), [["crash", 1]]);
	assert.doesNotMatch(log(), /run-backoff/);
});

test("the backoff holds the next wake until its time; a run that ends well clears it", async () => {
	const { s, clock } = await silentRun(3);
	world.loadPerCore = 0;
	await sleep(300); // a window for a wake that must not come: the wake reads the runs' clock, which stands
	assert.equal(world.pis.size, 1, "no run before the backoff's time (100 ms of the runs' clock in FAST_RUNS)");
	clock.advance(150);
	await until(() => world.pis.size === 2, "the next run after the backoff");
	const id = [...world.pis.keys()][1]!, pi = world.pis.get(id)!;
	await until(() => readRun(world.slot, "wA", id)?.pid, "the run's pid");
	const token = String((await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })).token);
	await take(s, token);
	assert.equal((await ask(s, { cmd: "run-done", token, note: "handled" })).ok, true);
	world.live.delete(pi.pid);
	await until(() => readRun(world.slot, "wA", id)?.outcome === "done", "done");
	assert.equal(status().notices.some((n) => n.id === "backoff"), false, "the notice goes with the backoff");
});

// --- a model that failed and a run that only idled after it (review F001) ----------------------------------------------------------------------------------------------

/** A run that took an intercom event, whose model call then failed, and that kept polling idle until the server ended it for idleness; `pane` runs report the failure on their poll (runmode.ts). */
const idleAfterFailure = async (how: "headless" | "pane", boss = false) => {
	world.setFlag(true, undefined, how === "headless");
	world.runTimers = { backoff: 20, idleSteer: 60, idleEnd: 60, bossAway: 60 };
	const s = await world.start();
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false });
	await until(() => world.client("sb-tower-wa"), "the tower identity");
	world.client("sb-tower-wa")!.incoming(from, { id: "m1", content: { text: "one" } });
	let token: string, run: string, gone: () => void;
	if (how === "headless") {
		const k = await kid(1);
		(token = await claim(s, k)), (run = k.run), (gone = () => k.exit(0));
	} else {
		await until(() => world.pis.size === 1, "the run to start");
		run = [...world.pis.keys()][0]!;
		const pi = world.pis.get(run)!;
		await until(() => readRun(world.slot, "wA", run)?.pid, "the run's pid");
		token = String((await ask(s, { cmd: "claim", runId: run, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })).token);
		gone = () => world.live.delete(pi.pid);
	}
	const id = await take(s, token);
	if (boss) assert.equal((await ask(s, { cmd: "run-boss", token })).ok, true, "the boss types in the run");
	if (how === "headless") [...world.kids.values()][0]!.say({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded" } });
	for (let i = 0; i < 200; i++) {
		const got = await ask(s, { cmd: "run-poll", token, idle: true, ...(how === "pane" ? { modelFailed: true } : {}) });
		if ((got.command as { type?: string } | undefined)?.type === "quit") break;
		await sleep(20);
	}
	if (how === "pane") await ask(s, { cmd: "run-done", token, left: true }); // what runmode.ts sends at the quit the server ordered (session_shutdown)
	gone();
	await until(() => readRun(world.slot, "wA", run)?.endedAt, "the run's end");
	return { id, run };
};

for (const how of ["headless", "pane"] as const) {
	test(`F001 (${how}): a run whose model failed and that only idled after it is ended idle without a count: its event goes back uncounted and the tower backs off`, async () => {
		const { id, run } = await idleAfterFailure(how);
		assert.equal(readRun(world.slot, "wA", run)?.outcome, "quit");
		assert.equal(status().crashes, undefined);
		assert.deepEqual(readQueue(world.slot, "wA").map((e) => [e.id, e.flag, e.crashes]), [[id, "crash", undefined]], "back for the next run, its count untouched");
		assert.match(log(), new RegExp(`run-backoff .*run=${run} cause=model n=1`));
	});
}

test("F001: a run the boss was in is never a failure outside its work: their leaving and the idle end after it keep the quit's own rules", async () => {
	const { run } = await idleAfterFailure("pane", true);
	assert.equal(readRun(world.slot, "wA", run)?.outcome, "quit");
	assert.doesNotMatch(log(), /run-backoff/);
});

// --- the scope of a backoff (review F002) ---------------------------------------------------------------------------------------------------------------------------------

const DEV1 = "a".repeat(26);
/** A pane run (local or ally) that takes what it is offered and then either ends well or idles after a failed model call until the server ends it; it is over when this returns. */
const paneRun = async (s: Running, n: number, end: "done" | "failed") => {
	await until(() => world.pis.size >= n, `run ${n} to start`);
	const run = [...world.pis.keys()][n - 1]!, pi = world.pis.get(run)!;
	await until(() => readRun(world.slot, "wA", run)?.pid, "the run's pid");
	const token = String((await ask(s, { cmd: "claim", runId: run, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })).token);
	for (let event = (await ask(s, { cmd: "run-poll", token, idle: true })).event as { id: string } | undefined; event; event = (await ask(s, { cmd: "run-poll", token, idle: true })).event as { id: string } | undefined)
		assert.equal((await ask(s, { cmd: "run-taken", token, id: event.id })).ok, true);
	if (end === "done") assert.equal((await ask(s, { cmd: "run-done", token, note: "handled" })).ok, true);
	else {
		for (let i = 0; i < 200; i++) {
			if (((await ask(s, { cmd: "run-poll", token, idle: true, modelFailed: true })).command as { type?: string } | undefined)?.type === "quit") break;
			await sleep(20);
		}
		await ask(s, { cmd: "run-done", token, left: true }); // runmode.ts's notice at the quit the server ordered
	}
	world.live.delete(pi.pid);
	await until(() => readRun(world.slot, "wA", run)?.endedAt, `run ${n}'s end`);
	return run;
};

test("F002: the local tower and each teammate's device back off on their own: an ally run's end neither clears nor adds to the local count, nor waits for it", async () => {
	world.setFlag(true);
	world.runTimers = { backoff: 60_000, idleSteer: 60, idleEnd: 60 };
	const s = await world.start();
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	world.client("sb-tower-wa")!.incoming(from, { id: "m1", content: { text: "one" } });
	const local = await paneRun(s, 1, "failed");
	assert.match(log(), new RegExp(`run-backoff .*run=${local} cause=model n=1`));
	world.ally.add("a1", DEV1, "hello from afar");
	world.ally.level.set(DEV1, "forward");
	world.expose?.allyWaiting("sb-tower-wa");
	await paneRun(s, 2, "done"); // the local backoff's minute does not hold the device's run
	assert.equal(status().notices.filter((n) => n.id === "backoff").length, 1, "the local backoff stands after the ally run's good end");
	world.ally.add("a2", DEV1, "again");
	world.expose?.allyWaiting("sb-tower-wa");
	const ally = await paneRun(s, 3, "failed");
	assert.match(log(), new RegExp(`run-backoff .*run=${ally} cause=model n=1`), "the device's first, not the tower's second");
});

// --- what lifts a backoff (review F003) ------------------------------------------------------------------------------------------------------------------------------------

test("F003: a boss message already in the queue does not skip the backoff; one that comes after it began lifts it once", async () => {
	world.setFlag(true, undefined, true);
	world.runTimers = { backoff: 60_000 };
	const s = await world.start();
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false });
	await until(() => world.client("sb-tower-wa"), "the tower identity");
	world.expose!.runs.boss("wA", "do it");
	const first = await kid(1);
	first.exit(0);
	await ended(first);
	assert.match(log(), /run-backoff .*cause=unclaimed n=1/);
	await sleep(400);
	assert.equal(world.kids.size, 1, "the queued boss message waits out the backoff with the rest");
	world.expose!.runs.boss("wA", "now, please");
	const second = await kid(2);
	second.exit(0);
	await ended(second);
	assert.match(log(), /run-backoff .*cause=unclaimed n=2/, "the failures in a row still count");
	await sleep(400);
	assert.equal(world.kids.size, 2, "the old messages do not lift the next backoff");
});

// --- what a lost run hands back (review F004) ------------------------------------------------------------------------------------------------------------------------------

test("F004: an event the run settled never goes back when the run is lost, whatever its kind; one it did not settle keeps its id and its place", async () => {
	const clock = (world.runClock = fakeClock());
	world.loadPerCore = 3;
	world.setFlag(true);
	const s = await world.start();
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	world.expose!.runs.boss("wA", "make a todo of it");
	world.client("sb-tower-wa")!.incoming(from, { id: "m1", content: { text: "later" } });
	await until(() => world.pis.size === 1, "the run to start");
	const run = [...world.pis.keys()][0]!, pi = world.pis.get(run)!;
	await until(() => readRun(world.slot, "wA", run)?.pid, "the run's pid");
	const token = String((await ask(s, { cmd: "claim", runId: run, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })).token);
	const order = readQueue(world.slot, "wA").map((e) => [e.id, e.kind]);
	const boss = order.find(([, kind]) => kind === "boss")![0]!, other = order.find(([, kind]) => kind === "intercom")![0]!;
	assert.deepEqual(new Set([await take(s, token), await take(s, token)]), new Set([boss, other]));
	world.expose!.runs.acted(run, [boss]); // what towers.ts records when a call of the run says it settled the event (the todo was made)
	for (let i = 0; i < 12 && !log().includes(`run-lost run=${run}`); i++) {
		const ticks = world.aliveCalls;
		clock.advance(25_000);
		await until(() => world.aliveCalls >= ticks + 2, "two watcher ticks", 20_000);
	}
	world.live.delete(pi.pid);
	await until(() => readRun(world.slot, "wA", run)?.outcome === "crashed", "the lost run's end");
	assert.match(log(), /run-backoff .*cause=busy/);
	assert.deepEqual(readQueue(world.slot, "wA").map((e) => [e.id, e.flag, e.crashes]), [[other, "crash", undefined]], "the settled boss message is gone; the other keeps its id");
});

// --- what makes a silent run the server's doing (review F006) ------------------------------------------------------------------------------------------------------------

test("F006: a pi that exits on its own while the server still waits for its poll is a crash, even over the load limit: only the watcher's verdict of lost, with the load at that moment, is not", async () => {
	const clock = (world.runClock = fakeClock());
	world.loadPerCore = 3;
	world.setFlag(true);
	const s = await world.start();
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	world.client("sb-tower-wa")!.incoming(from, { id: "m1", content: { text: "one" } });
	await until(() => world.pis.size === 1, "the run to start");
	const id = [...world.pis.keys()][0]!, pi = world.pis.get(id)!;
	await until(() => readRun(world.slot, "wA", id)?.pid, "the run's pid");
	const token = String((await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })).token);
	await take(s, token);
	// 100 s without a poll: past the 60 s `lost` of FAST_RUNS, short of the 180 s the server waits at 3 per core.
	for (let i = 0; i < 4; i++) {
		const ticks = world.aliveCalls;
		clock.advance(25_000);
		await until(() => world.aliveCalls >= ticks + 2, "two watcher ticks", 20_000);
	}
	assert.doesNotMatch(log(), new RegExp(`run-lost run=${id}`), "not lost yet");
	world.live.delete(pi.pid);
	await until(() => readRun(world.slot, "wA", id)?.outcome === "crashed", "the exit's end");
	assert.equal(status().crashes, 1, "its own exit counts");
	assert.doesNotMatch(log(), /run-backoff/);
});

// --- the exemption used up (re-review F001) ---------------------------------------------------------------------------------------------------------------------------------

test("re-review F001: seven runs in a row whose model failed and that idled until the server ended them: five back off, the sixth and the seventh are crashes, and the count never starts over", async () => {
	world.setFlag(true);
	world.runTimers = { backoff: 10, idleSteer: 40, idleEnd: 40 };
	const s = await world.start();
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	world.client("sb-tower-wa")!.incoming(from, { id: "m1", content: { text: "one" } });
	const seen: string[] = [];
	for (let n = 1; n <= 7; n++) {
		const run = await paneRun(s, n, "failed");
		const line = [...log().matchAll(new RegExp(`run-backoff .*run=${run} .*n=(\\d)`, "g"))][0];
		seen.push(line ? `backoff ${line[1]}` : `crashes ${status().crashes ?? 0}`);
		if (n === 6) assert.equal(status().crashes, 1, "the sixth books one crash");
	}
	assert.deepEqual(seen, ["backoff 1", "backoff 2", "backoff 3", "backoff 4", "backoff 5", "crashes 1", "crashes 2"]);
});

test("re-review F002: a device waiting out its backoff does not hold another device's run: the ally wake is moved sooner for it", async () => {
	world.setFlag(true);
	world.runTimers = { backoff: 60_000, idleSteer: 40, idleEnd: 40 };
	const s = await world.start();
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	world.ally.add("a1", DEV1, "hello from afar");
	world.ally.level.set(DEV1, "forward");
	world.expose?.allyWaiting("sb-tower-wa");
	const first = await paneRun(s, 1, "failed");
	assert.match(log(), new RegExp(`run-backoff .*run=${first} cause=model n=1`), "the first device waits a minute");
	const DEV2 = "b".repeat(26);
	world.ally.add("b1", DEV2, "and from elsewhere");
	world.ally.level.set(DEV2, "forward");
	world.expose?.allyWaiting("sb-tower-wa");
	const second = await paneRun(s, 2, "done");
	assert.equal(readRun(world.slot, "wA", second)?.device, DEV2);
});

test("re-review F007: a new boss message, or Retry, lifts the backoff and takes its notice down, which would name a time that no longer holds; the count goes on", async () => {
	world.setFlag(true, undefined, true);
	world.runTimers = { backoff: 60_000 };
	const s = await world.start();
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false });
	await until(() => world.client("sb-tower-wa"), "the tower identity");
	world.expose!.runs.boss("wA", "do it");
	for (const [n, lift] of [[1, () => world.expose!.runs.boss("wA", "now, please")], [2, () => ask(s, { cmd: "tower-retry", workspace: "wA" })]] as const) {
		const k = await kid(n);
		k.exit(0);
		await ended(k);
		assert.equal(status().notices.filter((x) => x.id === "backoff").length, 1, `backoff ${n} has its notice`);
		await lift();
		await kid(n + 1);
		assert.equal(status().notices.some((x) => x.id === "backoff"), false, `lift ${n}: no notice of a wait that is over`);
	}
	const third = await kid(3);
	third.exit(0);
	await ended(third);
	assert.match(log(), /run-backoff .*cause=unclaimed n=3/, "the failures in a row still count");
});
