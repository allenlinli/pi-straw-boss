import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { run } from "../src/server/cli.ts";
import { type Board, writeBoard, writeEnd } from "../src/train/board.ts";
import { type CarCtx, type CarParams, type CarToolDeps, trainCar } from "../src/traincar.ts";
import { carWorld, type CarWorld, COORD, INTEG, repo, TRAIN } from "./train-car-rig.ts";
import { CODE, SHA_A, SHA_B } from "./train-fixtures.ts";
import { cleanup, forwardEntry, slipBlock } from "./train-guard-rig.ts";

// A train lost in an sb server restart (live, 2026-12-03: FE2 train 2026-12-02-d). Its integrator ended it with `cli.mjs train end --outcome landed --commit …`, which returned ok, and then every
// `train_car landed` of its five received cars was refused ("this server holds no open of train …"), with or without carrier: the cars stayed received and their coordinators never heard they landed.
// Now `train end --outcome landed` lands the cars the integrator received for that train, each with its notice, and the integrator sets the fates of a train `train end` ended itself; each landed
// commit is checked on the base's remote branch, read from the integrator's workspace checkout as the check at `received` reads it.

const worlds: CarWorld[] = [];
afterEach(() => (worlds.splice(0).forEach((w) => w.done()), cleanup()));

const integratorDeps = (w: CarWorld): CarToolDeps => ({ role: () => "main", train: () => undefined, manifest: () => undefined, client: w.integ, home: w.root });
const integratorCtx = (...entries: unknown[]): CarCtx => ({ cwd: "/", sessionManager: { getBranch: () => entries } });
const received = { car: "T-15", state: "received", train: CODE, departs: "next train", project: "acme" } satisfies CarParams;
const landed = (commit: string, more: Partial<CarParams> = {}) => ({ car: "T-15", state: "landed", version: "4.2.0", commit, project: "acme", ...more }) as CarParams;
const board: Board = {
	v: 1, project: "acme", app: "web", code: CODE, writer: { session: TRAIN, pid: 4242, started: "2026-11-07T06:00:00.000Z" }, updated: "2026-11-07T07:00:00.000Z", round: 1,
	cars: [{ tickets: ["T-15"], branch: "fix/t-15", head: SHA_A, coordinator: COORD, departs: "next", accept: "none" }],
	steps: [{ id: 1, kind: "merge", name: "merge", status: "completed", round: 1, outcome: "passed" }, { id: 2, kind: "land", name: "land", status: "pending", round: 1 }],
};
const ending = (commit: string) => ({ v: 1 as const, outcome: "landed" as const, commit, reason: "the train was lost in an sb server restart after its merge", evidence: "git merge-base --is-ancestor on origin/develop", by: "cli train end (tester)", at: "2026-11-07T08:30:00.000Z" });

/** The server holds no open of train CODE (it started again since the open), and its integrator received car T-15 (head A) for that train in this server's life. */
async function lost() {
	const w = carWorld();
	worlds.push(w);
	const r = repo(w);
	w.forwarded();
	await trainCar(integratorDeps(w), received, integratorCtx(forwardEntry(COORD)));
	assert.equal(w.book.trainOf("acme", CODE), undefined);
	writeBoard(w.stateDir, board);
	return { w, ...r };
}
const states = (w: CarWorld) => w.book.read("acme").map((v) => v.file.states.map((s) => s.state).join(","));

test("the integrator lands a car of a train that train end ended, with or without carrier, checked on the base's remote branch; without the end it is refused as before", async () => {
	const { w, pushed, local } = await lost();
	await assert.rejects(trainCar(integratorDeps(w), landed(pushed), integratorCtx(forwardEntry(COORD))), /this server holds no open of train 2026-11-06-m[^]*train end/);
	writeEnd(w.stateDir, "acme", CODE, ending(pushed));
	await assert.rejects(trainCar(integratorDeps(w), landed(local), integratorCtx(forwardEntry(COORD))), /is not on develop/, "a commit that is not on the base's remote branch has not landed");
	const out = await trainCar(integratorDeps(w), landed(pushed, { carrier: CODE }), integratorCtx(forwardEntry(COORD)));
	assert.match(out.text, /^Car T-15 is landed/);
	assert.deepEqual(states(w), ["received,landed"]);
	assert.deepEqual(w.book.pending().map((p) => p.entry.state), ["received", "landed"], "its coordinator is told");
});

test("train end --outcome landed lands the cars the integrator received for that train and tells their coordinators; a car of another train, or one that ended, stays as it is", async () => {
	const { w, pushed } = await lost();
	// A car received for another train is not this train's.
	const other = slipBlock({ tickets: "T-16", head: SHA_B, branch: "fix/t-16" });
	w.book.noteForward({ fwd: "d".repeat(16), from: COORD, to: [INTEG], text: other });
	await trainCar(integratorDeps(w), { ...received, car: "T-16", train: "2026-11-06-x" }, integratorCtx(forwardEntry(COORD, other)));
	const out: string[] = [], err: string[] = [];
	const code = await run(["train", "end", "--project", "acme", "--train", CODE, "--outcome", "landed", "--commit", pushed, "--reason", "lost in a restart", "--evidence", "merge-base on origin/develop"], {
		out: (t) => out.push(t), err: (t) => err.push(t), stateDir: w.stateDir,
		train: { now: () => Date.parse("2026-11-07T08:30:00Z"), alive: () => false, user: "tester", land: async (project, train, version) => (await w.call({ cmd: "cars-ended", project, train, ...(version ? { version } : {}) })) as never },
	});
	assert.equal(code, 0, err.join(""));
	const said = JSON.parse(out.join(""));
	assert.equal(said.ok, true);
	assert.deepEqual(said.cars, { landed: ["T-15"], refused: [] });
	const view = w.book.read("acme").find((v) => v.file.car.head === SHA_A)!;
	assert.deepEqual(view.file.states.map((s) => s.state), ["received", "landed"]);
	const land = view.file.states[1]!;
	assert.deepEqual([land.commit, land.version, land.by.session], [pushed, `train ${CODE}`, INTEG]);
	assert.deepEqual(w.book.read("acme").find((v) => v.file.car.head === SHA_B)!.file.states.map((s) => s.state), ["received"]);
	assert.deepEqual(w.book.pending().filter((p) => p.entry.state === "landed").map((p) => p.file.car.tickets[0]), ["T-15"], "its coordinator is told");
	// Asked again, nothing is left to land.
	assert.deepEqual((await w.call({ cmd: "cars-ended", project: "acme", train: CODE }))?.landed, []);
});

test("cars-ended lands nothing for a train that train end did not end landed", async () => {
	const { w, pushed } = await lost();
	assert.match(String((await w.call({ cmd: "cars-ended", project: "acme", train: CODE }))?.error), /train 2026-11-06-m was not ended by train end with outcome landed/);
	writeEnd(w.stateDir, "acme", CODE, { ...ending(pushed), outcome: "none", commit: undefined } as never);
	assert.match(String((await w.call({ cmd: "cars-ended", project: "acme", train: CODE }))?.error), /was not ended by train end with outcome landed/);
	assert.deepEqual(states(w), ["received"]);
});
