import assert from "node:assert/strict";
import { test } from "node:test";
import { derivedId } from "../src/server/towerdirect.ts";
import { readNotes, readRun } from "../src/server/towerrunstore.ts";
import { readQueue } from "../src/server/towerstore.ts";
import { fakeClock } from "./fake-clock.ts";
import { until } from "./server-world.ts";
import { COORD, DOOR, type Event, loc, NEWS, requeueRig, RM, SLIP, SLIP_BODY } from "./requeue-rig.ts";

// The lost slip of 2026-11-29 (MP-5924): tower run 052ae411 of w15X was woken by one intercom event (08:38:34Z) and took a coordinator's car slip that came while it lived (08:46:52Z). Its tools did not answer, so it forwarded
// nothing and never called tower_done; idle, it was steered and then quit at 08:54:12Z ("(ended without a note)"). The quit removed every event the run had taken, as if it had handled them, so no later run took the slip and the
// integrator never got it. An intercom event a run took is now back in the queue for the next run when the run ends without its own handoff note and without having acted on that event (what its tool calls say they settled,
// tests/run-settle.test.ts), unless the boss was in the run (a car slip excepted); an event it acted on is never handed to another run, after a crash or a restart either. An ally run's messages too.

const r = requeueRig();
const { ask, towerClient, withCars, started, claimed, exit, outcomeOf, idleOut, queued } = r;

test("the lost slip of 2026-11-29: a run woken by one event takes a car slip that comes mid-run, quits idle without a note, and both events go back to the queue for the next run, which takes them", async () => {
	const clock = (r.world.runClock = fakeClock());
	const s = await started();
	towerClient().incoming(RM, { id: "m4061", content: { text: NEWS } } as never);
	const run = await claimed(s, 1);
	assert.deepEqual(run.events.map((e) => e.text), [NEWS]);
	// While the run lives, the coordinator's slip comes (seq 4063) and the run takes it at its next idle poll.
	towerClient().incoming(COORD, { id: "m4063", content: { text: SLIP } } as never);
	await until(() => queued().length === 2, "the slip queued");
	assert.deepEqual((await run.take()).map((e) => e.text), [SLIP]);
	assert.equal(r.world.pis.size, 1, "the live run takes it: no second run");
	// Its tools did nothing (the model's calls never reached the server), so it forwarded nothing and called no tower_done.
	assert.equal(await idleOut(clock, run), "quit");
	assert.equal(readNotes(r.world.slot, "wA").at(-1)!.note, "(ended without a note)");
	// Neither event was handled: both wait again, untaken, and say so to the run that gets them.
	assert.deepEqual(queued().map((e) => [e.text, e.taken, e.flag]), [[NEWS, undefined, "returned"], [SLIP, undefined, "returned"]]);
	const next = await claimed(s, 2);
	assert.deepEqual(next.events.map((e) => [e.text, e.flag]), [[NEWS, "returned"], [SLIP, "returned"]]);
	assert.match(next.brief, /2 events came back from a run that ended without acting on them or a handoff note: check what was done, then handle them\./);
});

test("an event the run acted on in the turn it started is never handed to another run; a car slip is not settled by a plain reply to its sender, only by what names it", async () => {
	const clock = (r.world.runClock = fakeClock());
	const s = await started();
	towerClient().incoming(RM, { id: "m1", content: { text: NEWS } } as never);
	towerClient().incoming(COORD, { id: "m2", content: { text: SLIP } } as never);
	const run = await claimed(s, 1);
	const [news, car] = run.events;
	assert.deepEqual([news!.text, car!.text], [NEWS, SLIP]);
	// The news's turn tells the coordinator; the slip's turn only says it is looking at it.
	assert.equal((await run.tool("tower_reply", { to: COORD.id, message: "FE2 is cut: your cars may go" }, news!.id)).ok, true);
	assert.equal((await run.tool("board_read", {}, car!.id)).ok, true, "a read is no act");
	assert.equal((await run.tool("tower_reply", { to: COORD.id, message: "looking at MP-5924" }, car!.id)).ok, true);
	assert.deepEqual(readRun(r.world.slot, "wA", run.id)!.acted, [news!.id], "kept on the run's record, which a restart reads");
	assert.equal(await idleOut(clock, run), "quit");
	assert.deepEqual(queued().map((e) => [e.text, e.flag]), [[SLIP, "returned"]], "the news went with the run that acted on it; the slip waits");
});

test("a car slip the door forwarded is not handed on after a quit: the integrator gets it once", async () => {
	const clock = (r.world.runClock = fakeClock());
	const s = await started();
	towerClient().incoming(COORD, { id: "m1", content: { text: SLIP } } as never);
	const run = await claimed(s, 1);
	const opened = await run.tool("boss_open_main", { ...DOOR, request: SLIP_BODY, sender: COORD.id }, run.events[0]!.id);
	assert.equal(opened.ok, true, JSON.stringify(opened));
	assert.equal(await idleOut(clock, run), "quit");
	assert.deepEqual(queued(), [], "nothing for another run to forward again");
	assert.equal(towerClient().sent.filter((m) => m.to === "opened-1" && m.text.includes("MP-5924")).length, 1);
});

test("an event two runs ended without acting on is parked with a notice, so a run that cannot handle it does not wake run after run", async () => {
	const clock = (r.world.runClock = fakeClock());
	const s = await started();
	towerClient().incoming(COORD, { id: "m1", content: { text: SLIP } } as never);
	const first = await claimed(s, 1);
	assert.equal(await idleOut(clock, first), "quit");
	assert.deepEqual(queued().map((e) => [e.flag, e.crashes]), [["returned", 1]]);
	const second = await claimed(s, 2);
	assert.deepEqual(second.events.map((e) => e.flag), ["returned"]);
	assert.equal(await idleOut(clock, second), "quit");
	assert.deepEqual(queued(), []);
	assert.deepEqual(readQueue(r.world.slot, "wA", true).map((e) => [e.text, e.flag, e.crashes]), [[SLIP, "returned", 2]]);
	const notices = ((await ask(s, { cmd: "status" })).towers as { service: { notices: { text: string }[] } }[])[0]!.service.notices;
	assert.ok(notices.some((n) => n.text === "An event was parked after two runs ended without acting on it: intercom work-on"), JSON.stringify(notices));
});

test("a run the boss was in and left: what it took was told to them there, but a car slip it neither forwarded nor answered goes back", async () => {
	const s = await started();
	towerClient().incoming(RM, { id: "m1", content: { text: NEWS } } as never);
	towerClient().incoming(COORD, { id: "m2", content: { text: SLIP } } as never);
	const run = await claimed(s, 1);
	assert.equal(run.events.length, 2);
	assert.equal((await ask(s, { cmd: "run-boss", token: run.token })).ok, true, "the boss types in the run");
	assert.equal((await ask(s, { cmd: "run-done", token: run.token, left: true })).ok, true, "and quits it");
	exit(run.id);
	assert.equal(await outcomeOf(run.id), "done");
	assert.equal(readNotes(r.world.slot, "wA").at(-1)!.note, "(the boss left the run)");
	assert.deepEqual(queued().map((e) => [e.text, e.flag]), [[SLIP, "returned"]]);
});

test("the run's own tower_done covers what it took: nothing goes back", async () => {
	const s = await started();
	towerClient().incoming(RM, { id: "m1", content: { text: NEWS } } as never);
	const run = await claimed(s, 1);
	assert.equal((await run.done("- RM's news needs nobody")).ok, true);
	exit(run.id);
	assert.equal(await outcomeOf(run.id), "done");
	assert.deepEqual(queued(), []);
});

test("after a server restart a crash still keeps what the run acted on from another run: the acts are on the run's record", async () => {
	const s = await started();
	towerClient().incoming(RM, { id: "m1", content: { text: NEWS } } as never);
	towerClient().incoming(COORD, { id: "m2", content: { text: SLIP } } as never);
	const run = await claimed(s, 1);
	assert.equal((await run.tool("tower_reply", { to: COORD.id, message: "FE2 is cut" }, run.events[0]!.id)).ok, true);
	await s.handle.shutdown(0);
	await s.handle.done;
	exit(run.id);
	r.world.clients.length = 0;
	const second = await r.world.start(withCars());
	await second.handle.ready;
	assert.equal(await outcomeOf(run.id), "crashed");
	assert.deepEqual(queued().map((e) => [e.text, e.flag]), [[SLIP, "crash"]]);
});

test("an ally run that quits idle: a message it acted on leaves the inbox, one it did not waits for the device's next run", async () => {
	const clock = (r.world.runClock = fakeClock());
	const DEV = "a".repeat(26);
	const s = await started();
	r.world.linkAnswers.set("send", () => ({ ok: true, text: "Sent to the device.", details: {} }));
	r.world.ally.add("x1", DEV, "is the build green?");
	r.world.ally.add("x2", DEV, "and the docs?");
	r.world.expose?.allyWaiting("sb-tower-wa");
	const run = await claimed(s, 1);
	assert.equal(readRun(r.world.slot, "wA", run.id)!.kind, "ally");
	assert.deepEqual(run.events.map((e) => e.id), ["x1", "x2"]);
	const sent = await run.tool("tower_send", { device: DEV, message: "green" }, "x1");
	assert.equal(sent.ok, true, JSON.stringify(sent));
	assert.equal(await idleOut(clock, run), "quit");
	assert.deepEqual(r.world.ally.takenIds, ["x1"]);
	const next = await claimed(s, 2);
	assert.equal(readRun(r.world.slot, "wA", next.id)!.device, DEV);
	assert.deepEqual(next.events.map((e) => e.id), ["x2"]);
});

test("review F004: after a server restart a boss message the dead run acted on is not handed to another run either; the slip it did not act on comes back", async () => {
	const s = await started();
	r.world.expose!.runs.boss("wA", "make a todo of it");
	towerClient().incoming(COORD, { id: "m2", content: { text: SLIP } } as never);
	const run = await claimed(s, 1);
	const boss = run.events.find((e) => e.kind === "boss")!;
	assert.equal((await run.tool("tower_reply", { to: COORD.id, message: "the todo is made" }, boss.id)).ok, true);
	await s.handle.shutdown(0);
	await s.handle.done;
	exit(run.id);
	r.world.clients.length = 0;
	const second = await r.world.start(withCars());
	await second.handle.ready;
	assert.equal(await outcomeOf(run.id), "crashed");
	assert.deepEqual(queued().map((e) => [e.text, e.flag]), [[SLIP, "crash"]]);
});

test("a headless run the last server left behind: its events come back as after a crash, but for the ones its record says it acted on", async () => {
	r.world.setFlag(true, undefined, true);
	r.world.setDirect(false); // setFlag wrote a new config.json: the slip reaches the run as it did before the direct paths (the direct-on twin below)
	const s = await r.world.start();
	await s.handle.ready;
	assert.equal((await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false })).ok, true);
	await until(() => towerClient(), "the tower identity to register");
	r.world.sessions = [{ ...RM, herdrLocation: loc("wA:p1") as never }, { ...COORD, herdrLocation: loc("wA:p2") as never }];
	towerClient().incoming(RM, { id: "m1", content: { text: NEWS } } as never);
	towerClient().incoming(COORD, { id: "m2", content: { text: SLIP } } as never);
	await until(() => r.world.kids.size === 1, "the headless run to spawn");
	const k = [...r.world.kids.values()][0]!;
	const got = await ask(s, { cmd: "claim", runId: k.run, pane: "", pid: k.pid, nonce: k.nonce, liveBrief: true });
	assert.equal(got.ok, true, JSON.stringify(got));
	const token = String(got.token), ids: string[] = [];
	for (let e = (await ask(s, { cmd: "run-poll", token, idle: true })).event as Event | undefined; e; e = (await ask(s, { cmd: "run-poll", token, idle: true })).event as Event | undefined) (await ask(s, { cmd: "run-taken", token, id: e.id }), ids.push(e.id));
	assert.equal(ids.length, 2);
	assert.equal((await ask(s, { cmd: "run-tool", token, tool: "tower_reply", args: { to: COORD.id, message: "FE2 is cut" }, turn: ids[0] })).ok, true);
	await s.handle.shutdown(0);
	await s.handle.done;
	r.world.clients.length = 0;
	const second = await r.world.start();
	await second.handle.ready;
	await until(() => readRun(r.world.slot, "wA", k.run)?.outcome === "quit", "the next server to close the run's record");
	assert.deepEqual(readQueue(r.world.slot, "wA").map((e) => [e.text, e.flag]), [[SLIP, "crash"]]);
});

test("the direct-on twin: a car slip that sb could not deliver itself reaches the headless run, and when the last server left that run behind it comes back as after a crash, with sb's note and its delivery key", async () => {
	r.world.setFlag(true, undefined, true);
	const s = await r.world.start();
	await s.handle.ready;
	assert.equal((await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false })).ok, true);
	await until(() => towerClient(), "the tower identity to register");
	// The project keeps an integrator of its own, opened before the door (no marker): the door forwards nothing (ForwardAsBefore), so the slip goes to the tower with sb's note (towerdirect.ts `directSlip`).
	r.world.herdr.addTab("wA:t9", "integ", "wA:p9");
	Object.assign(r.world.herdr.pane("wA:p9").tokens, { sb_role: "main", sb_duty: "integrator" });
	r.world.sessions = [{ ...RM, herdrLocation: loc("wA:p1") as never }, { ...COORD, herdrLocation: loc("wA:p2") as never }, { id: "own-1", name: "integ FE2", herdrLocation: loc("wA:p9") as never }];
	towerClient().incoming(RM, { id: "m1", content: { text: NEWS } } as never);
	towerClient().incoming(COORD, { id: "m2", content: { text: SLIP } } as never);
	await until(() => queued().length === 2, "the news and the slip that fell back");
	const note = String(queued()[1]!.note);
	assert.match(note, /^sb could not deliver this car slip itself: .*already runs an integrator of its own/);
	await until(() => r.world.kids.size === 1, "the headless run to spawn");
	const k = [...r.world.kids.values()][0]!;
	const got = await ask(s, { cmd: "claim", runId: k.run, pane: "", pid: k.pid, nonce: k.nonce, liveBrief: true });
	assert.equal(got.ok, true, JSON.stringify(got));
	const token = String(got.token), events: Event[] = [];
	for (let e = (await ask(s, { cmd: "run-poll", token, idle: true })).event as Event | undefined; e; e = (await ask(s, { cmd: "run-poll", token, idle: true })).event as Event | undefined) (await ask(s, { cmd: "run-taken", token, id: e.id }), events.push(e));
	assert.deepEqual(events.map((e) => e.text), [NEWS, `${note}\n\n${SLIP}`], "the run reads sb's note with the slip");
	assert.equal((await ask(s, { cmd: "run-tool", token, tool: "tower_reply", args: { to: COORD.id, message: "FE2 is cut" }, turn: events[0]!.id })).ok, true);
	await s.handle.shutdown(0);
	await s.handle.done;
	r.world.clients.length = 0;
	const second = await r.world.start();
	await second.handle.ready;
	await until(() => readRun(r.world.slot, "wA", k.run)?.outcome === "quit", "the next server to close the run's record");
	const back = readQueue(r.world.slot, "wA");
	assert.deepEqual(back.map((e) => [e.text, e.flag]), [[SLIP, "crash"]]);
	assert.equal(back[0]!.note, note, "the next run still reads why sb did not deliver it");
	assert.equal(back[0]!.dlv, derivedId("m2"), "and forwards it under the direct try's delivery key, so the integrator keeps one copy");
});

test("review F004: a headless run the last server left behind keeps a boss message it acted on from the next run too", async () => {
	r.world.setFlag(true, undefined, true);
	r.world.setDirect(false); // setFlag wrote a new config.json: the slip reaches the run as it did before the direct paths
	const s = await r.world.start();
	await s.handle.ready;
	assert.equal((await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false })).ok, true);
	await until(() => towerClient(), "the tower identity to register");
	r.world.sessions = [{ ...COORD, herdrLocation: loc("wA:p2") as never }];
	r.world.expose!.runs.boss("wA", "make a todo of it");
	towerClient().incoming(COORD, { id: "m2", content: { text: SLIP } } as never);
	await until(() => r.world.kids.size === 1, "the headless run to spawn");
	const k = [...r.world.kids.values()][0]!;
	const got = await ask(s, { cmd: "claim", runId: k.run, pane: "", pid: k.pid, nonce: k.nonce, liveBrief: true });
	assert.equal(got.ok, true, JSON.stringify(got));
	const token = String(got.token), events: Event[] = [];
	for (let e = (await ask(s, { cmd: "run-poll", token, idle: true })).event as Event | undefined; e; e = (await ask(s, { cmd: "run-poll", token, idle: true })).event as Event | undefined) (await ask(s, { cmd: "run-taken", token, id: e.id }), events.push(e));
	const boss = events.find((e) => e.kind === "boss")!;
	assert.equal((await ask(s, { cmd: "run-tool", token, tool: "tower_reply", args: { to: COORD.id, message: "the todo is made" }, turn: boss.id })).ok, true);
	await s.handle.shutdown(0);
	await s.handle.done;
	r.world.clients.length = 0;
	const second = await r.world.start();
	await second.handle.ready;
	await until(() => readRun(r.world.slot, "wA", k.run)?.outcome === "quit", "the next server to close the run's record");
	assert.deepEqual(readQueue(r.world.slot, "wA").map((e) => [e.text, e.flag]), [[SLIP, "crash"]]);
});

test("an ally run the server ends because its sender lost dispatch hands its messages back as before: none is offered again to a run at the lower level", async () => {
	const DEV = "a".repeat(26);
	const s = await started();
	r.world.ally.level.set(DEV, "dispatch");
	r.world.ally.add("x1", DEV, "deploy it");
	r.world.expose?.allyWaiting("sb-tower-wa");
	const run = await claimed(s, 1);
	assert.deepEqual(run.events.map((e) => e.id), ["x1"]);
	r.world.ally.level.set(DEV, "forward");
	await until(async () => ((await run.poll()).command as { type: string } | undefined)?.type === "quit", "the quit order");
	exit(run.id);
	assert.equal(await outcomeOf(run.id), "quit");
	assert.equal(readRun(r.world.slot, "wA", run.id)!.detail, "the sender lost dispatch");
	assert.deepEqual(r.world.ally.takenIds, ["x1"]);
	assert.deepEqual(r.world.ally.waiting("sb-tower-wa"), [], "nothing waits for a run at the lower level");
});
