import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { archivePath, isArchived, liveFolder } from "../src/train/archive.ts";
import { type Board, writeBoard, writeEnd, writeYard } from "../src/train/board.ts";
import { type CarCtx, type CarParams, type CarToolDeps, trainCar } from "../src/traincar.ts";
import { until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";
import { archiver, HOUR, LANDED, plantCar, plantTrain, sha, step } from "./train-archive-rig.ts";
import { carWorld, type CarWorld, COORD, INTEG, PUBLIC_URL, repo, TRAIN } from "./train-car-rig.ts";
import { CODE, SHA_A, SHA_B } from "./train-fixtures.ts";
import { cleanup, forwardEntry, slipBlock } from "./train-guard-rig.ts";

// A late word about a train that has left (docs/specs/2026-12-23-train-archive.md): the train comes back first and every check is the one it always was. And the server that does the moving.

const worlds: CarWorld[] = [];
afterEach(() => (worlds.splice(0).forEach((w) => w.done()), cleanup()));
const deps = (w: CarWorld): CarToolDeps => ({ role: () => "main", train: () => undefined, manifest: () => undefined, client: w.integ, home: w.root });
const ctx = (...entries: unknown[]): CarCtx => ({ cwd: "/", sessionManager: { getBranch: () => entries } });
const landed = (commit: string) => ({ car: "T-15", state: "landed", version: "4.2.0", commit, project: "acme" }) as CarParams;
const states = (w: CarWorld) => w.book.read("acme").map((v) => v.file.states.map((s) => s.state).join(","));

/** A train that `train end` ended with its car still received: it left at the longest wait. */
async function gone() {
	const w = carWorld();
	worlds.push(w);
	const { pushed, local } = repo(w);
	w.forwarded();
	await trainCar(deps(w), { car: "T-15", state: "received", train: CODE, departs: "next train", project: "acme" }, ctx(forwardEntry(COORD)));
	w.opens.set(`acme/${CODE}`, { main: TRAIN, sender: INTEG, pane: "wA:p2", train: { project: "acme", code: CODE }, kept: { base: "develop", heads: [SHA_A], url: PUBLIC_URL } });
	w.gone(TRAIN);
	const board: Board = {
		v: 1, project: "acme", app: "web", code: CODE, writer: { session: TRAIN, pid: 4242, started: "2026-11-07T06:00:00.000Z" }, updated: "2026-11-07T07:00:00.000Z", round: 1,
		cars: [{ tickets: ["T-15"], branch: "fix/t-15", head: SHA_A, coordinator: COORD, departs: "next", accept: "none" }], steps: [step(1, "merge", "completed", { outcome: "passed" }), step(2, "land", "pending")],
	};
	writeBoard(w.stateDir, board);
	writeEnd(w.stateDir, "acme", CODE, { v: 1, outcome: "landed", commit: pushed, reason: "lost in a restart", evidence: "merge-base", by: "cli train end (t)", at: "2026-11-07T07:30:00.000Z" });
	w.tick(2 * HOUR);
	const a = archiver(w.stateDir, { at: w.now, book: { lifeOn: (...k) => w.book.lifeOn(...k), viewOf: (...k) => w.book.viewOf(...k) } });
	assert.equal(await a.look(), 1);
	assert.match(String(a.logs.find((l) => l.event === "train-archive-missing")?.facts.missing), /car T-15 has no end/);
	return { w, a, pushed, local, wire: () => Object.assign(w.deps, { keepTrain: a.keep }) };
}

test("the integrator lands a car whose train has left: the train comes back, the commit is checked as before, and the train leaves again with the car's end", async () => {
	const { w, a, pushed, local, wire } = await gone();
	await assert.rejects(trainCar(deps(w), landed(pushed), ctx(forwardEntry(COORD))), /this server holds no open of train/, "with no way back the proof is missing, which refuses");
	wire();
	await assert.rejects(trainCar(deps(w), landed(local), ctx(forwardEntry(COORD))), /is not on develop/);
	assert.deepEqual(states(w), ["received"]);
	w.merged(pushed);
	assert.match((await trainCar(deps(w), landed(pushed), ctx(forwardEntry(COORD)))).text, /^Car T-15 is landed/);
	assert.deepEqual([states(w), existsSync(liveFolder(w.stateDir, "acme", CODE))], [["received,landed"], true]);
	assert.equal(await a.look(), 0, "its notice is on its way");
	assert.equal(a.logs.at(-1)?.facts.guard, "back");
	w.tick(HOUR);
	assert.equal(await a.look(), 1);
	assert.match(String(a.logs.filter((l) => l.event === "train-archive-missing").at(-1)?.facts.missing), /the (received|landed) notice of car T-15 is not delivered/);
});

test("an archive that cannot be put back refuses the car, and sets nothing", async () => {
	const { w, pushed, wire } = await gone();
	wire();
	writeFileSync(archivePath(w.stateDir, "acme", CODE), "{");
	await assert.rejects(trainCar(deps(w), landed(pushed), ctx(forwardEntry(COORD))), /train 2026-11-06-m has finished and cannot be brought back from the archive/);
	assert.deepEqual(states(w), ["received"]);
});

test("a receipt for a train that has left is refused as for one that ended", async () => {
	const { w, wire } = await gone();
	wire();
	const other = slipBlock({ tickets: "T-16", head: SHA_B, branch: "fix/t-16" });
	w.book.noteForward({ fwd: "d".repeat(16), from: COORD, to: [INTEG], text: other });
	await assert.rejects(trainCar(deps(w), { car: "T-16", state: "received", train: CODE, departs: "next train", project: "acme" }, ctx(forwardEntry(COORD, other))), /train 2026-11-06-m already assembled/);
});

test("a returned car keeps the tier its yard row gave it, for when the yard lists its train no more", async () => {
	const w = carWorld();
	worlds.push(w);
	repo(w);
	w.forwarded();
	await trainCar(deps(w), { car: "T-15", state: "received", train: CODE, departs: "next train", project: "acme" }, ctx(forwardEntry(COORD)));
	const at = new Date(w.now()).toISOString();
	writeYard(w.stateDir, { v: 1, project: "acme", updated: at, writer: { session: INTEG, pid: 111, started: at }, trains: [{ code: CODE, app: "web", status: "opened", session: "train", cars: [{ tickets: ["T-15"], branch: "fix/t-15", head: SHA_A, coordinator: COORD, departs: "next", accept: "none", risk: { declared: "light", tier: "medium", signals: ["core"], bumped: "2026-11-06-a" } }] }] });
	await w.integ.set({ state: "returned", car: { project: "acme", head: SHA_A }, fields: { reason: "red" } });
	assert.equal(w.book.viewOf("acme", "web", SHA_A)?.file.effectiveTier, "medium");
});

// ---- the server

/** A server beside one settled train. `look` is one whole look of the server's own; the server makes its first by itself. */
async function served(env: NodeJS.ProcessEnv, body: (w: TowerWorld, code: string, look: () => Promise<void>) => Promise<void>) {
	const w = new TowerWorld(), now = Date.now(), code = `${new Date(now).toISOString().slice(0, 10)}-a`;
	Object.assign(w.env, env);
	plantTrain(w.slot.stateDir, code, [sha(1)], { updated: new Date(now - 5 * 60_000).toISOString(), steps: LANDED });
	plantCar(w.slot.stateDir, sha(1), { end: "landed", train: code, at: new Date(now - 4 * 60_000).toISOString() });
	let look: (() => Promise<void>) | undefined, every = 0;
	await w.start({ gui: false, archiveEvery: (fn, ms) => ((look = fn, every = ms), () => {}), prune: { every: () => () => {} } });
	try {
		await until(() => look !== undefined, "the server looks for finished trains");
		assert.equal(every, 60_000);
		await body(w, code, look!);
	} finally { await w.close(); }
}
test("a server moves a settled train at its first look, and goes on looking", () => served({}, async (w, code, look) => {
	await until(() => isArchived(w.slot.stateDir, "acme", code) && !existsSync(liveFolder(w.slot.stateDir, "acme", code)), "the train left");
	await look(); // the first look is over
	const next = code.replace(/a$/, "b");
	plantTrain(w.slot.stateDir, next, [], { updated: new Date().toISOString(), steps: LANDED });
	await look();
	assert.equal(isArchived(w.slot.stateDir, "acme", next), true, "a later look moves the next one");
}));
test("with the merge train off the server moves nothing", () => served({ STRAW_BOSS_INTEGRATION: "off" }, async (w, code, look) => {
	await look();
	assert.deepEqual([isArchived(w.slot.stateDir, "acme", code), existsSync(liveFolder(w.slot.stateDir, "acme", code))], [false, true]);
}));
