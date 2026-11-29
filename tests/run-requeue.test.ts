import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { callControl } from "../src/server/socket.ts";
import { readNotes, readRun } from "../src/server/towerrunstore.ts";
import { readQueue } from "../src/server/towerstore.ts";
import { fakeClock } from "./fake-clock.ts";
import { type Running, until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";
import { slip } from "./train-fixtures.ts";

// The lost slip of 2026-11-29 (MP-5924): tower run 052ae411 of w15X was woken by one intercom event (08:38:34Z) and took a coordinator's car slip that came while it lived (08:46:52Z). Its tools did not answer, so it forwarded
// nothing and never called tower_done; idle, it was steered and then quit at 08:54:12Z ("(ended without a note)"). The quit removed every event the run had taken, as if it had handled them, so no later run took the slip and the
// integrator never got it. An intercom event a run took is now back in the queue for the next run when the run ends without its own handoff note and without having acted on that event (a send or reply in the turn the event
// started, a forward of it, or a reply that settles it), unless the boss was in the run (a car slip excepted); an event it acted on is never handed to another run, after a crash or a restart either. An ally run's messages too.

let world: TowerWorld;
let dir = "";
beforeEach(() => {
	world = new TowerWorld();
	world.setFlag(true);
	dir = realpathSync(mkdtempSync(join(tmpdir(), "psb-run-requeue-")));
	mkdirSync(join(dir, ".straw-boss"));
	mkdirSync(join(dir, ".git"));
	writeFileSync(join(dir, ".straw-boss", "apps.json"), JSON.stringify({ integration: { project: "acme" }, apps: [{ name: "web", dir: "apps/web", integration: { base: "develop" } }] }));
	world.herdr.workspace("wA").worktree = { checkout_path: dir };
});
afterEach(async () => {
	await world.close();
	rmSync(dir, { recursive: true, force: true });
});

type Reply = Record<string, unknown> & { ok: boolean; error?: string };
type Event = { id: string; kind: string; text: string; flag?: string };
const ask = (r: Running, cmd: Record<string, unknown>) => callControl(r.handle.endpoint, world.record()!.secret, cmd as { cmd: string }).then((x) => x.reply as Reply);
const towerClient = () => world.client("sb-tower-wa")!;
const loc = (paneId: string) => ({ status: "ok", workspace: { id: "wA", label: "Alpha" }, tab: { id: "wA:t1", label: "work" }, paneId });
const header = (from: { id: string; name: string }, kind: string, why: string) => `[straw net from=${from.name} id=${from.id} role=main workspace=Alpha kind=${kind} scope=tower to=x reply=none why=${why}]`;
const RM = { id: "01a22212-260d-7139-bcb5-930e84e5d168", name: "RM release plan" };
const COORD = { id: "01a21221-b15a-75be-8619-f7ab0167be41", name: "work-on" };
const NEWS = `${header(RM, "call_peer", "milestone")} RM 11/28: FE2 cut done, v8.19.0 tagged.`;
const SLIP = `${header(COORD, "call_tower", "shared")} ${slip({ coordinator: COORD.id, accept: "none", tickets: "MP-5924" })}`;
const DOOR = { role: "integrator", project: "acme" };

/** The server's options with a car book that keeps nothing (the integrator's door asks it). */
const withCars = () => ({ towers: { ...world.options().options.towers, cars: { noteForward() {}, noteTrain() {}, remoteOf: async () => undefined, appRemotesOf: async () => ({}), appNamesOf: async () => [] } as never } });
async function started() {
	const s = await world.start(withCars());
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	world.sessions = [{ ...RM, herdrLocation: loc("wA:p1") as never }, { ...COORD, herdrLocation: loc("wA:p2") as never }];
	// The integrator the door opens joins as the tower's own main under the name the opener gave it.
	const orig = world.herdr.onAgentStart!;
	let n = 0;
	world.herdr.onAgentStart = (p, args) => {
		orig(p, args);
		if (args.includes("--sb-run")) return;
		const name = args[args.indexOf("--name") + 1]!;
		p.tokens.sb_role = "main";
		if (/^integ \S+$/.test(name)) p.tokens.sb_duty = "integrator";
		world.sessions.push({ id: `opened-${++n}`, name, herdrLocation: loc(p.pane_id) as never });
	};
	return s;
}
const runIds = () => [...world.pis.keys()].filter((k) => /^[0-9a-f]{16}$/.test(k));
/** The nth run of this world, claimed, with the events waiting for it taken (each one confirmed, as the run's extension does). */
async function claimed(s: Running, n: number) {
	await until(() => runIds().length >= n, `run ${n} to start`);
	const id = runIds()[n - 1]!, pi = world.pis.get(id)!;
	await until(() => readRun(world.slot, "wA", id)?.pid, "the run's pid to be recorded");
	let got: Reply | undefined;
	await until(async () => ((got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })), got.ok && !got.wait), "the claim");
	const token = String(got!.token);
	const take = async () => {
		const events: Event[] = [];
		for (;;) {
			const event = (await ask(s, { cmd: "run-poll", token, idle: true })).event as Event | undefined;
			if (!event) return events;
			assert.equal((await ask(s, { cmd: "run-taken", token, id: event.id })).ok, true);
			events.push(event);
		}
	};
	const events = await take();
	return {
		id, token, events, brief: String(got!.brief), take,
		/** A tool call in the turn `turn` started (runmode.ts sends the event that started the turn with every call). */
		tool: (name: string, args: Record<string, unknown>, turn?: string) => ask(s, { cmd: "run-tool", token, tool: name, args, ...(turn ? { turn } : {}) }),
		done: (note: string) => ask(s, { cmd: "run-done", token, note }),
		poll: (idle = true) => ask(s, { cmd: "run-poll", token, idle }),
	};
}
const exit = (id: string) => world.live.delete(world.pis.get(id)!.pid);
const outcomeOf = async (id: string) => {
	await until(() => readRun(world.slot, "wA", id)?.outcome, "the run to end", 20_000);
	return readRun(world.slot, "wA", id)!.outcome;
};
/** Two whole watcher ticks at the runs' clock: what a tick does at the clock's frozen time it has done before the check after it. */
const watcherTicks = async () => {
	const from = world.aliveCalls;
	await until(() => world.aliveCalls >= from + 2, "two watcher ticks", 20_000);
};
/** Awake time on the runs' clock, in steps shorter than `lost`, the run polling idle after each: returns the first command the run is told. */
const idleFor = async (clock: ReturnType<typeof fakeClock>, run: { poll(idle?: boolean): Promise<Reply> }, ms: number) => {
	for (let left = ms; left > 0; left -= 30_000) {
		clock.advance(Math.min(30_000, left));
		await watcherTicks();
		const got = (await run.poll()).command as { type: string } | undefined;
		if (got) return got.type;
	}
	return undefined;
};
/** The run sits idle with nothing to do and no tower_done: the server steers it after a minute and quits it five minutes later (runs.ts `idleSteer`, `idleEnd`). */
const idleOut = async (clock: ReturnType<typeof fakeClock>, run: { id: string; poll(idle?: boolean): Promise<Reply> }) => {
	assert.equal(await idleFor(clock, run, 60_000), "steer");
	assert.equal(await idleFor(clock, run, 300_000), "quit");
	exit(run.id);
	return outcomeOf(run.id);
};
const queued = () => readQueue(world.slot, "wA");

test("the lost slip of 2026-11-29: a run woken by one event takes a car slip that comes mid-run, quits idle without a note, and both events go back to the queue for the next run, which takes them", async () => {
	const clock = (world.runClock = fakeClock());
	const s = await started();
	towerClient().incoming(RM, { id: "m4061", content: { text: NEWS } } as never);
	const run = await claimed(s, 1);
	assert.deepEqual(run.events.map((e) => e.text), [NEWS]);
	// While the run lives, the coordinator's slip comes (seq 4063) and the run takes it at its next idle poll.
	towerClient().incoming(COORD, { id: "m4063", content: { text: SLIP } } as never);
	await until(() => queued().length === 2, "the slip queued");
	assert.deepEqual((await run.take()).map((e) => e.text), [SLIP]);
	assert.equal(world.pis.size, 1, "the live run takes it: no second run");
	// Its tools did nothing (the model's calls never reached the server), so it forwarded nothing and called no tower_done.
	assert.equal(await idleOut(clock, run), "quit");
	assert.equal(readNotes(world.slot, "wA").at(-1)!.note, "(ended without a note)");
	// Neither event was handled: both wait again, untaken, and say so to the run that gets them.
	assert.deepEqual(queued().map((e) => [e.text, e.taken, e.flag]), [[NEWS, undefined, "returned"], [SLIP, undefined, "returned"]]);
	const next = await claimed(s, 2);
	assert.deepEqual(next.events.map((e) => [e.text, e.flag]), [[NEWS, "returned"], [SLIP, "returned"]]);
	assert.match(next.brief, /2 events came back from a run that ended without acting on them or a handoff note: check what was done, then handle them\./);
});

test("an event the run acted on in the turn it started is never handed to another run; a car slip is not settled by a plain reply to its sender, only by what names it", async () => {
	const clock = (world.runClock = fakeClock());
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
	assert.deepEqual(readRun(world.slot, "wA", run.id)!.acted, [news!.id], "kept on the run's record, which a restart reads");
	assert.equal(await idleOut(clock, run), "quit");
	assert.deepEqual(queued().map((e) => [e.text, e.flag]), [[SLIP, "returned"]], "the news went with the run that acted on it; the slip waits");
});

test("a car slip the door forwarded is not handed on after a quit: the integrator gets it once", async () => {
	const clock = (world.runClock = fakeClock());
	const s = await started();
	towerClient().incoming(COORD, { id: "m1", content: { text: SLIP } } as never);
	const run = await claimed(s, 1);
	const opened = await run.tool("boss_open_main", { ...DOOR, request: SLIP.slice(SLIP.indexOf("] ") + 2), sender: COORD.id }, run.events[0]!.id);
	assert.equal(opened.ok, true, JSON.stringify(opened));
	assert.equal(await idleOut(clock, run), "quit");
	assert.deepEqual(queued(), [], "nothing for another run to forward again");
	assert.equal(towerClient().sent.filter((m) => m.to === "opened-1" && m.text.includes("MP-5924")).length, 1);
});

test("an event two runs ended without acting on is parked with a notice, so a run that cannot handle it does not wake run after run", async () => {
	const clock = (world.runClock = fakeClock());
	const s = await started();
	towerClient().incoming(COORD, { id: "m1", content: { text: SLIP } } as never);
	const first = await claimed(s, 1);
	assert.equal(await idleOut(clock, first), "quit");
	assert.deepEqual(queued().map((e) => [e.flag, e.crashes]), [["returned", 1]]);
	const second = await claimed(s, 2);
	assert.deepEqual(second.events.map((e) => e.flag), ["returned"]);
	assert.equal(await idleOut(clock, second), "quit");
	assert.deepEqual(queued(), []);
	assert.deepEqual(readQueue(world.slot, "wA", true).map((e) => [e.text, e.flag, e.crashes]), [[SLIP, "returned", 2]]);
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
	assert.equal(readNotes(world.slot, "wA").at(-1)!.note, "(the boss left the run)");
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
	world.clients.length = 0;
	const second = await world.start(withCars());
	await second.handle.ready;
	assert.equal(await outcomeOf(run.id), "crashed");
	assert.deepEqual(queued().map((e) => [e.text, e.flag]), [[SLIP, "crash"]]);
});

test("an ally run that quits idle: a message it acted on leaves the inbox, one it did not waits for the device's next run", async () => {
	const clock = (world.runClock = fakeClock());
	const DEV = "a".repeat(26);
	const s = await started();
	world.linkAnswers.set("send", () => ({ ok: true, text: "Sent to the device.", details: {} }));
	world.ally.add("x1", DEV, "is the build green?");
	world.ally.add("x2", DEV, "and the docs?");
	world.expose?.allyWaiting("sb-tower-wa");
	const run = await claimed(s, 1);
	assert.equal(readRun(world.slot, "wA", run.id)!.kind, "ally");
	assert.deepEqual(run.events.map((e) => e.id), ["x1", "x2"]);
	const sent = await run.tool("tower_send", { device: DEV, message: "green" }, "x1");
	assert.equal(sent.ok, true, JSON.stringify(sent));
	assert.equal(await idleOut(clock, run), "quit");
	assert.deepEqual(world.ally.takenIds, ["x1"]);
	const next = await claimed(s, 2);
	assert.equal(readRun(world.slot, "wA", next.id)!.device, DEV);
	assert.deepEqual(next.events.map((e) => e.id), ["x2"]);
});

test("a headless run the last server left behind: its events come back as after a crash, but for the ones its record says it acted on", async () => {
	world.setFlag(true, undefined, true);
	const s = await world.start();
	await s.handle.ready;
	assert.equal((await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false })).ok, true);
	await until(() => towerClient(), "the tower identity to register");
	world.sessions = [{ ...RM, herdrLocation: loc("wA:p1") as never }, { ...COORD, herdrLocation: loc("wA:p2") as never }];
	towerClient().incoming(RM, { id: "m1", content: { text: NEWS } } as never);
	towerClient().incoming(COORD, { id: "m2", content: { text: SLIP } } as never);
	await until(() => world.kids.size === 1, "the headless run to spawn");
	const k = [...world.kids.values()][0]!;
	const got = await ask(s, { cmd: "claim", runId: k.run, pane: "", pid: k.pid, nonce: k.nonce, liveBrief: true });
	assert.equal(got.ok, true, JSON.stringify(got));
	const token = String(got.token), ids: string[] = [];
	for (let e = (await ask(s, { cmd: "run-poll", token, idle: true })).event as Event | undefined; e; e = (await ask(s, { cmd: "run-poll", token, idle: true })).event as Event | undefined) (await ask(s, { cmd: "run-taken", token, id: e.id }), ids.push(e.id));
	assert.equal(ids.length, 2);
	assert.equal((await ask(s, { cmd: "run-tool", token, tool: "tower_reply", args: { to: COORD.id, message: "FE2 is cut" }, turn: ids[0] })).ok, true);
	await s.handle.shutdown(0);
	await s.handle.done;
	world.clients.length = 0;
	const second = await world.start();
	await second.handle.ready;
	await until(() => readRun(world.slot, "wA", k.run)?.outcome === "quit", "the next server to close the run's record");
	assert.deepEqual(readQueue(world.slot, "wA").map((e) => [e.text, e.flag]), [[SLIP, "crash"]]);
});

test("an ally run the server ends because its sender lost dispatch hands its messages back as before: none is offered again to a run at the lower level", async () => {
	const DEV = "a".repeat(26);
	const s = await started();
	world.ally.level.set(DEV, "dispatch");
	world.ally.add("x1", DEV, "deploy it");
	world.expose?.allyWaiting("sb-tower-wa");
	const run = await claimed(s, 1);
	assert.deepEqual(run.events.map((e) => e.id), ["x1"]);
	world.ally.level.set(DEV, "forward");
	await until(async () => ((await run.poll()).command as { type: string } | undefined)?.type === "quit", "the quit order");
	exit(run.id);
	assert.equal(await outcomeOf(run.id), "quit");
	assert.equal(readRun(world.slot, "wA", run.id)!.detail, "the sender lost dispatch");
	assert.deepEqual(world.ally.takenIds, ["x1"]);
	assert.deepEqual(world.ally.waiting("sb-tower-wa"), [], "nothing waits for a run at the lower level");
});
