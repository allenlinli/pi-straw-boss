import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { readDelivery, writeDelivery } from "../src/server/allyledger.ts";
import { fileOf } from "../src/server/record.ts";
import { addNote, readRun } from "../src/server/towerrunstore.ts";
import { fakeClock } from "./fake-clock.ts";
import { until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";

let world: TowerWorld;
beforeEach(() => {
	world = new TowerWorld();
	world.runClock = fakeClock();
	world.runTimers = { claim: 60_000, watch: 60_000 };
});
afterEach(async () => {
	await world.expose?.runs.stop();
	await world.expose?.runs.detach("wA");
	await world.close();
});

const setup = async (headless = false, ally = false) => {
	world.setFlag(true, undefined, headless);
	await (await world.start()).handle.ready;
	const { runs } = world.expose!;
	await world.expose!.ensure({ workspace: "wA", view: false });
	if (ally) {
		world.ally.add("m1", "a".repeat(26), "one");
		runs.pokeAllies(world.ally.identity);
	} else runs.notice("wA", "one", "m1");
	return runs;
};
const request = async (n = 1) => {
	const id = () => [...world.pis.keys(), ...world.kids.keys()][n - 1];
	await until(() => id() && readRun(world.slot, "wA", id()!)?.pid, `run ${n} to have its PID`);
	const runId = id()!, kid = world.kids.get(runId), pi = world.pis.get(runId);
	return kid ? { runId, pid: kid.pid, nonce: kid.nonce } : { runId, pid: pi!.pid, pane: pi!.pane, started: `T-${pi!.pid}` };
};
const claims = (id: string) => readFileSync(fileOf(world.slot, "log"), "utf8").split("\n").filter(line => line.includes("run-claim ") && line.includes(`run=${id}`)).length;

/** Hold just this brief's broker read. Later claims and the watcher can finish before it. */
const holdBrief = async <T>(start: () => Promise<T>) => {
	const client = world.client("sb-tower-wa")!, list = client.listSessions;
	const entered = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
	client.listSessions = async () => {
		client.listSessions = list;
		entered.resolve();
		await held.promise;
		return list();
	};
	const reply = start();
	await Promise.race([entered.promise, reply.then(() => assert.fail("the request skipped its brief"))]);
	return () => { held.resolve(); return reply; };
};

for (const headless of [false, true]) test(`a late ${headless ? "headless" : "pane"} claim cannot turn an unclaimed crash back into a running tower`, async () => {
	const runs = await setup(headless), req = await request(), queued = runs.queue("wA");
	const complete = await holdBrief(() => runs.claim(req));
	// Keep the next wake behind the answer hold until we have inspected the crash.
	runs.answering("wA", true);
	if (headless) {
		world.kids.get(req.runId)!.exit(1);
		await until(() => runs.status("wA")?.lastRun, "the child exit");
	} else {
		world.live.delete(req.pid);
		await runs.tick();
		await runs.tick(); // two sightings of the dead pi, without a Herdr restart
	}
	const ended = readRun(world.slot, "wA", req.runId)!, standing = runs.status("wA")!;
	assert.equal(ended.outcome, "crashed");
	assert.equal(ended.claimed, undefined);
	assert.equal(standing.state, "standing");
	assert.equal(standing.run, undefined);
	world.runClock!.advance(656);
	const late = await complete();
	assert.deepEqual(readRun(world.slot, "wA", req.runId), ended);
	assert.deepEqual(runs.status("wA"), standing);
	assert.equal(late.ok, false);
	assert.equal(claims(req.runId), 0);
	assert.deepEqual(runs.queue("wA"), queued);
	runs.answering("wA", false);
	const next = await runs.claim(await request(2));
	assert.ok("token" in next);
	const poll = await runs.poll({ token: next.token, idle: true });
	assert.ok("event" in poll && poll.event?.id === queued[0]!.id);
	assert.equal(runs.taken({ token: next.token, id: queued[0]!.id }).ok, true);
});

for (const ally of [false, true]) test(`the previous ${ally ? "ally" : "local"} run's brief cannot claim over its successor`, async () => {
	const runs = await setup(false, ally), req = await request();
	const complete = await holdBrief(() => runs.claim(req));
	runs.takeoverBegin();
	await runs.takeoverEnd();
	const next = await request(2), before = runs.status("wA");
	assert.notEqual(next.runId, req.runId);
	const late = await complete();
	assert.deepEqual(runs.status("wA"), before);
	assert.equal(late.ok, false);
	assert.equal(readRun(world.slot, "wA", req.runId)?.claimed, undefined);
	assert.equal(claims(req.runId), 0);
	const winner = await runs.claim(next);
	assert.ok("token" in winner);
	assert.equal(winner.kind, ally ? "ally" : "local");
});

test("two overlapping claims issue just one token; the slower brief cannot replace it", async () => {
	const runs = await setup(), req = await request();
	const complete = await holdBrief(() => runs.claim(req));
	const winner = await runs.claim({ ...req, liveBrief: true });
	assert.ok("token" in winner);
	const late = await complete();
	assert.ok(!late.ok && /claimed already/.test(late.error));
	assert.equal(claims(req.runId), 1);
	assert.equal(runs.runOf(winner.token)?.id, req.runId);
	await runs.release({ token: winner.token });
	assert.equal(runs.runOf(winner.token), undefined);
});

for (const headless of [false, true]) test(`a takeover during the brief ${headless ? "allows the headless" : "holds the pane"} claim`, async () => {
	const runs = await setup(headless), req = await request();
	const complete = await holdBrief(() => runs.claim(req));
	runs.takeoverBegin();
	const reply = await complete();
	if (headless) assert.ok("token" in reply);
	else assert.ok("wait" in reply);
	assert.equal(readRun(world.slot, "wA", req.runId)?.claimed, headless || undefined);
	await runs.takeoverEnd();
});

test("a tower identity that went offline during the brief holds the claim until it is live", async () => {
	const runs = await setup(), req = await request(), client = world.client("sb-tower-wa")!;
	const complete = await holdBrief(() => runs.claim(req));
	client.connected = false;
	const reply = await complete();
	client.connected = true;
	assert.ok("wait" in reply);
	assert.equal(readRun(world.slot, "wA", req.runId)?.claimed, undefined);
	assert.ok("token" in await runs.claim(req));
});

test("a stopping server cannot commit a claim after handing its run back", async () => {
	const runs = await setup(), req = await request();
	const complete = await holdBrief(() => runs.claim(req));
	await runs.stop();
	const late = await complete();
	assert.ok(!("token" in late));
	assert.equal(readRun(world.slot, "wA", req.runId)?.claimed, undefined);
	assert.equal(claims(req.runId), 0);
});

test("a stopped server's late ally brief cannot settle a returned message through its inbox read", async () => {
	const device = "a".repeat(26);
	world.ally.level.set(device, "dispatch");
	writeDelivery(world.slot, "wA", { id: "m1", device, team: "team-1", level: "dispatch", state: "returned", returns: 1, at: new Date().toISOString() });
	const runs = await setup(false, true), req = await request();
	const complete = await holdBrief(() => runs.claim(req));
	await runs.stop();
	world.ally.level.set(device, "reply"); // a read by the active server would now drop it
	const late = await complete();
	assert.equal(readDelivery(world.slot, "wA", "m1")?.state, "returned");
	assert.equal(world.ally.takenCalls, 0);
	assert.ok(!("token" in late));
});

test("a refreshed brief that outlives its claim is not sent to the released run", async () => {
	const runs = await setup(), claim = await runs.claim(await request());
	assert.ok("token" in claim);
	addNote(world.slot, "wA", { run: "another", at: new Date().toISOString(), kind: "local", note: "new briefing" });
	const complete = await holdBrief(() => runs.poll({ token: claim.token, idle: true }));
	await runs.release({ token: claim.token });
	const late = await complete();
	assert.ok(!late.ok && late.error === "unknown_token");
});

test("clearing a departing boss's digest cannot put an already released tower back into closing", async () => {
	const runs = await setup(), claim = await runs.claim(await request());
	assert.ok("token" in claim);
	const { token } = claim;
	assert.equal(runs.present({ token }).ok, true);
	const leaving = runs.done({ token, left: true });
	await runs.release({ token });
	await leaving;
	assert.equal(runs.status("wA")?.run, undefined);
	assert.equal(runs.status("wA")?.state, "standing");
});
