import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { callControl } from "../src/server/socket.ts";
import { readRun } from "../src/server/towerrunstore.ts";
import { readQueue } from "../src/server/towerstore.ts";
import type { fakeClock } from "./fake-clock.ts";
import { type Running, until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";
import { slip } from "./train-fixtures.ts";

// The world of the tests of what becomes of the events a tower run took when it ends (tests/run-requeue.test.ts, tests/run-settle.test.ts): a tower world whose workspace wA has a checkout with an integrator
// project, a car book that keeps nothing, mains that call the tower, and a run the test claims and drives over the control socket as the run's extension does. Each test file calls `requeueRig()` once at its top.

export type Reply = Record<string, unknown> & { ok: boolean; error?: string };
export type Event = { id: string; kind: string; text: string; flag?: string };
export const header = (from: { id: string; name: string }, kind: string, why: string) => `[straw net from=${from.name} id=${from.id} role=main workspace=Alpha kind=${kind} scope=tower to=x reply=none why=${why}]`;
export const RM = { id: "01a22212-260d-7139-bcb5-930e84e5d168", name: "RM release plan" };
export const COORD = { id: "01a21221-b15a-75be-8619-f7ab0167be41", name: "work-on" };
export const NEWS = `${header(RM, "call_peer", "milestone")} RM 11/28: FE2 cut done, v8.19.0 tagged.`;
export const SLIP = `${header(COORD, "call_tower", "shared")} ${slip({ coordinator: COORD.id, accept: "none", tickets: "MP-5924" })}`;
export const SLIP_BODY = SLIP.slice(SLIP.indexOf("] ") + 2);
export const DOOR = { role: "integrator", project: "acme" };
export const loc = (paneId: string, ws = "wA") => ({ status: "ok", workspace: { id: ws, label: "Alpha" }, tab: { id: `${ws}:t1`, label: "work" }, paneId });

export function requeueRig() {
	let world!: TowerWorld, dir = "";
	beforeEach(() => {
		world = new TowerWorld();
		world.setFlag(true);
		world.setDirect(false); // the runs' own settling of slips and waits, which the direct paths fall back to (towerdirect.ts)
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
	const ask = (r: Running, cmd: Record<string, unknown>) => callControl(r.handle.endpoint, world.record()!.secret, cmd as { cmd: string }).then((x) => x.reply as Reply);
	const towerClient = () => world.client("sb-tower-wa")!;
	/** The server's options with a car book that keeps nothing (the integrator's door asks it). */
	const withCars = (over: Record<string, unknown> = {}) => ({ towers: { ...world.options().options.towers, ...over, cars: { noteForward() {}, noteTrain() {}, remoteOf: async () => undefined, appRemotesOf: async () => ({}), appNamesOf: async () => [] } as never } });
	/** A server with the tower of wA; RM and the coordinator are live mains. The integrator the door opens joins as the tower's own main under the name the opener gave it. `over`: options of the tower service. */
	async function started(over: Record<string, unknown> = {}) {
		const s = await world.start(withCars(over));
		await s.handle.ready;
		await ask(s, { cmd: "ensure-tower", workspace: "wA" });
		world.sessions = [{ ...RM, herdrLocation: loc("wA:p1") as never }, { ...COORD, herdrLocation: loc("wA:p2") as never }];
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
	/** A claimed run: its events taken (each one confirmed, as the run's extension does), its tools called in the turn an event started (runmode.ts sends that event's id with every call). */
	const driven = (s: Running, id: string, got: Reply) => {
		const token = String(got.token);
		const take = async () => {
			const events: Event[] = [];
			for (;;) {
				const event = (await ask(s, { cmd: "run-poll", token, idle: true })).event as Event | undefined;
				if (!event) return events;
				assert.equal((await ask(s, { cmd: "run-taken", token, id: event.id })).ok, true);
				events.push(event);
			}
		};
		return {
			id, token, brief: String(got.brief), take,
			tool: (name: string, args: Record<string, unknown>, turn?: string) => ask(s, { cmd: "run-tool", token, tool: name, args, ...(turn ? { turn } : {}) }),
			done: (note: string) => ask(s, { cmd: "run-done", token, note }),
			poll: (idle = true) => ask(s, { cmd: "run-poll", token, idle }),
		};
	};
	/** The nth run of this world, claimed, with the events waiting for it taken. */
	async function claimed(s: Running, n: number) {
		await until(() => runIds().length >= n, `run ${n} to start`);
		const id = runIds()[n - 1]!, pi = world.pis.get(id)!;
		await until(() => readRun(world.slot, "wA", id)?.pid, "the run's pid to be recorded");
		let got: Reply | undefined;
		await until(async () => ((got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })), got.ok && !got.wait), "the claim");
		const run = driven(s, id, got!);
		return { ...run, events: await run.take() };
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
	/** The run sits idle with nothing to do and no tower_done: the server steers it after a minute and quits it five minutes later (runs.ts `idleSteer`, `idleEnd`). `before` runs between the quit order and pi's exit. */
	const idleOut = async (clock: ReturnType<typeof fakeClock>, run: { id: string; poll(idle?: boolean): Promise<Reply> }, before?: () => void) => {
		assert.equal(await idleFor(clock, run, 60_000), "steer");
		assert.equal(await idleFor(clock, run, 300_000), "quit");
		before?.();
		exit(run.id);
		return outcomeOf(run.id);
	};
	const queued = () => readQueue(world.slot, "wA");
	return { get world() { return world; }, ask, towerClient, withCars, started, runIds, driven, claimed, exit, outcomeOf, watcherTicks, idleFor, idleOut, queued };
}
