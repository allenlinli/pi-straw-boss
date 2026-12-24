import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { CarBook, type TrainRecord } from "../src/server/carbook.ts";
import { type BoardStep, writeBoard, writeEnd } from "../src/train/board.ts";
import { type CarCtx, type CarParams, type CarToolDeps, trainCar } from "../src/traincar.ts";
import { join } from "node:path";
import { carWorld, type CarWorld, COORD, INTEG, PUBLIC_URL, repo, startOf, TRAIN } from "./train-car-rig.ts";
import { CODE, SHA_A, SHA_B } from "./train-fixtures.ts";
import { cleanup, forwardEntry, slipBlock } from "./train-guard-rig.ts";

// A car that joins a train already open (boss 2026-12-05, 「允許在合併前加入」). On 2026-12-05 an integrator received a car for train 2026-12-04-zj after that train had opened: the receipt was taken silently, the server's record of the
// train kept only the heads of its manifest, and the train's train_car, its set and the integrator's land with carrier all refused the car, which really merged. Now the integrator's own receipt that names a train it opened, of the
// car's app, which has not run its round-1 assemble, adds the car's head to that train; a train past that point refuses the receipt, and a train never adds a car itself.

import { carFacts } from '../src/train/carfacts.ts';
import { factLine } from '../src/carline.ts';
import { stateLine } from '../src/train/cars.ts';
const worlds: CarWorld[] = [];
test('failed advisory checkout lookup cannot refuse receipt',async()=>{
 const w=carWorld(); worlds.push(w); let reads=0;
 w.deps.checkoutOf=async()=>{ if (++reads<=2) throw Error('workspaces unavailable'); return w.checkout; };
 w.book.noteForward({fwd:'f'.repeat(16),from:COORD,to:[INTEG],text:slipBlock(JOINED)});
 const result=await receive(w); assert.match(result.text,/is received/); assert.equal(w.book.viewOf('acme','web',SHA_B)?.file.clash,undefined);
});
test('clash is receipt advice; the row forgets a peer that ends',async()=>{
 const w=carWorld(); worlds.push(w);
 for(const head of [SHA_A,SHA_B]) { w.book.noteForward({fwd:head.slice(0,16),from:COORD,to:[INTEG],text:slipBlock({...JOINED,head})}); const out=await receive(w,CODE,head); if(head===SHA_B) assert.match(out.text,/clashes: T-16 ticket/); }
 const file=w.book.viewOf('acme','web',SHA_B)!.file; assert.equal(file.clash?.pairs[0]?.head,SHA_A); assert.match(stateLine(file,file.states[0]!),/clashes: T-16 ticket/);
 const row=()=>{const lives=w.book.read('acme').map(v=>({file:v.file,lives:1})); const facts=carFacts({project:'acme',now:w.now(),trains:[],others:lives,life:(app,head)=>lives.find(l=>l.file.app===app&&l.file.car.head===head),seen:()=>0}); return factLine(facts.find(f=>f.head===SHA_B)!,'en',w.now()).line;};
 assert.match(row(),/⚠ clash T-16/); await trainCar(integratorDeps(w),{car:'T-16',head:SHA_A,state:'returned',reason:'split',project:'acme'},joinedCtx(SHA_A)); assert.doesNotMatch(row(),/⚠ clash/);
});
afterEach(() => (worlds.splice(0).forEach((w) => w.done()), cleanup()));

const JOINED = { tickets: "T-16", branch: "fix/t-16", head: SHA_B };
const refused = (promise: Promise<unknown>, pattern: RegExp | string) => assert.rejects(promise, typeof pattern === "string" ? (e: Error) => (assert.ok(e.message.includes(pattern), `${e.message}\n(wanted ${pattern})`), true) : pattern);
const integratorDeps = (w: CarWorld): CarToolDeps => ({ role: () => "main", train: () => undefined, manifest: () => undefined, client: w.integ, home: w.root });
/** The train's tool on a manifest whose text names none of the joined car: it finds that car among the cars the server holds for it. */
const trainDeps = (w: CarWorld): CarToolDeps => ({ role: () => "train", train: () => ({ project: "acme", code: CODE }), manifest: () => ({ app: "web", cars: [], leftOut: [] }), client: w.train, home: w.root });
const ctx = (...entries: unknown[]): CarCtx => ({ cwd: "/", sessionManager: { getBranch: () => entries } });
const joinedCtx = (head = SHA_B) => ctx(forwardEntry(COORD, slipBlock({ ...JOINED, head })));
const receive = (w: CarWorld, train = CODE, head = SHA_B) => trainCar(integratorDeps(w), { car: "T-16", state: "received", train, departs: "next train", project: "acme" } satisfies CarParams, joinedCtx(head));

/** Train CODE opened on a manifest of car T-15 (SHA_A) for app web, as trainnote.ts notes it; then T-16 forwarded to the integrator after the open. */
async function world(over: Partial<TrainRecord> = {}, head = SHA_B) {
	const w = carWorld();
	worlds.push(w);
	// What the server tells the train when a car joins it (RV-F002): the session and the text, and whether it was delivered.
	const told: [string, string][] = [];
	Object.assign(w.deps, { tellTrain: async (to: string, text: string) => (told.push([to, text]), deliver.ok ? "delivered" : false) });
	const { pushed } = repo(w);
	const url = await w.book.remoteOf(w.checkout);
	w.book.noteTrain({ project: "acme", code: CODE, session: TRAIN, pane: "wA:p2", integrator: INTEG, app: "web", base: "develop", heads: [SHA_A], ...(url ? { url } : {}), ...over });
	w.book.noteForward({ fwd: "f".repeat(16), from: COORD, to: [INTEG], text: slipBlock({ ...JOINED, head }) });
	return { w, pushed, told };
}
const deliver = { ok: true };
const board = (w: CarWorld, steps: BoardStep[], over: { round?: number } = {}) => writeBoard(w.stateDir, { v: 1, project: "acme", app: "web", code: CODE, writer: { session: TRAIN, pid: 4242, started: "2026-11-07T06:00:00.000Z" }, updated: "2026-11-07T07:00:00.000Z", round: over.round ?? 1, cars: [], steps });
const trainSecret = async (w: CarWorld) => String((await w.call({ cmd: "cars-register", session: TRAIN, pid: 222, pane: "wA:p2", started: startOf(222) }))?.secret);
const step = (id: number, kind: BoardStep["kind"], status: BoardStep["status"]): BoardStep => ({ id, kind, name: kind, status, round: 1 });

test("a car received for an open train that has not assembled joins it: the train reads it, sets it, and lands it", async () => {
	const { w, pushed, told } = await world();
	// The train holds before its first assemble (a release cut, say): it is open and held, and takes the car.
	board(w, [step(1, "hold", "in_progress"), step(2, "assemble", "pending")]);
	const out = await receive(w);
	assert.match(out.text, /^Car T-16 is received\./);
	// RV-F002: the train is told once, and the integrator's answer says the car joined and the train was told.
	assert.match(out.text, new RegExp(`It joined train ${CODE}, which had not run its round-1 assemble; the train \\(session ${TRAIN}\\) was told to assemble it in round 1\\.`));
	assert.deepEqual(told.map(([to]) => to), [TRAIN]);
	assert.match(told[0]![1], new RegExp(`car T-16 \\(app web, head ${SHA_B}\\) joined train ${CODE}[^]*Assemble it in round 1`));
	assert.deepEqual(w.book.trainOf("acme", CODE)?.heads, [SHA_A, SHA_B]);
	assert.ok(w.logs.some((l) => l.startsWith("train-car-joined ") && l.includes(CODE) && l.includes(SHA_B)), w.logs.join("\n"));
	// cars-read of the train lists it, and the train's own train_car finds it there although its manifest names it nowhere.
	assert.ok((await w.train.read("acme")).some((v) => v.file.car.head === SHA_B));
	w.merged(pushed, SHA_B);
	const landed = await trainCar(trainDeps(w), { car: "T-16", state: "landed", version: "4.2.0", commit: pushed }, ctx());
	assert.match(landed.text, /^Car T-16 is landed\./);
	assert.deepEqual(w.book.read("acme").find((v) => v.file.car.head === SHA_B)?.file.states.map((s) => s.state), ["received", "landed"]);
});

test("once the train is gone, the integrator lands a joined car with carrier naming that train", async () => {
	const { w, pushed } = await world();
	await receive(w);
	w.gone(TRAIN);
	w.merged(pushed, SHA_B);
	const out = await trainCar(integratorDeps(w), { car: "T-16", state: "landed", carrier: CODE, version: "4.2.0", commit: pushed, project: "acme" }, joinedCtx());
	assert.match(out.text, /^Car T-16 is landed\./);
});

test("a receipt for a train that ran its round-1 assemble, ended or set a car is refused, and nothing joins", async () => {
	const word = `sb: train ${CODE} already assembled; receive this car for the next train`;
	for (const [what, setup] of [
		["an assemble in progress", (w: CarWorld) => void board(w, [step(1, "assemble", "in_progress")])],
		["a completed assemble and a review", (w: CarWorld) => void board(w, [step(1, "assemble", "completed"), step(2, "review", "pending")])],
		["round 2", (w: CarWorld) => void board(w, [step(1, "assemble", "pending")], { round: 2 })],
		["an end", (w: CarWorld) => void (board(w, []), writeEnd(w.stateDir, "acme", CODE, { v: 1, outcome: "none", reason: "stopped", evidence: "/r/end.log", by: TRAIN, at: "2026-11-07T07:30:00.000Z" }))],
	] as const) {
		const { w } = await world();
		setup(w);
		await refused(receive(w), word);
		assert.deepEqual([w.book.trainOf("acme", CODE)?.heads, w.book.read("acme").length], [[SHA_A], 0], what);
	}
	// A car of the manifest the train already set says the train is past its first assemble, whatever its board says (or that it wrote none).
	const { w } = await world();
	w.book.noteForward({ fwd: "a".repeat(16), from: COORD, to: [INTEG], text: slipBlock({ head: SHA_A }) });
	await trainCar(integratorDeps(w), { car: "T-15", state: "received", train: CODE, departs: "next", project: "acme" }, ctx(forwardEntry(COORD, slipBlock({ head: SHA_A }))));
	const secret = await trainSecret(w), evidence = join(w.root, "unit.log");
	w.freeze(evidence);
	assert.equal((await w.call({ cmd: "cars-set", secret, state: "dropped", car: { project: "acme", app: "web", head: SHA_A }, fields: { round: 1, reason: "unit red", evidence } }))?.ok, true);
	await refused(receive(w), word);
	assert.deepEqual(w.book.trainOf("acme", CODE)?.heads, [SHA_A]);
});

test("a car that fails the checks of the open is refused and joins nothing: no remote read at the open, a head on the base already, another app", async () => {
	const none = await world({ url: undefined });
	await refused(receive(none.w), `sb: car T-16 cannot join train ${CODE}: its open read no remote of the project, so the car's landing could not be checked; receive it for the next train`);
	assert.deepEqual(none.w.book.trainOf("acme", CODE)?.heads, [SHA_A]);
	const on = await world({}, undefined);
	on.w.book.noteForward({ fwd: "b".repeat(16), from: COORD, to: [INTEG], text: slipBlock({ ...JOINED, head: on.pushed }) });
	await refused(receive(on.w, CODE, on.pushed), /is on develop of the project's remote already/);
	assert.deepEqual(on.w.book.trainOf("acme", CODE)?.heads, [SHA_A]);
	const api = await world({ app: "api" });
	await refused(receive(api.w), `sb: train ${CODE} carries app api, not web: receive car T-16 for a train of app web`);
	assert.deepEqual(api.w.book.trainOf("acme", CODE)?.heads, [SHA_A]);
});

test("a train never adds a car to itself, and a receipt that names no train the server holds joins nothing, as before", async () => {
	const { w } = await world();
	const secret = await trainSecret(w);
	const set = (state: string, fields: Record<string, unknown>) => w.call({ cmd: "cars-set", secret, state, car: { project: "acme", app: "web", head: SHA_B }, fields });
	assert.equal((await set("received", { train: CODE, departs: "next" }))?.error, "sb: only the integrator sets received");
	assert.match(String((await set("returned", { reason: "x" }))?.error), new RegExp(`sb: car with head ${SHA_B.slice(0, 12)} is not in the manifest of train ${CODE}`));
	assert.deepEqual(w.book.trainOf("acme", CODE)?.heads, [SHA_A]);
	// No train of that code: the car is received for it as before, and no train changes.
	await receive(w, "2026-11-06-z");
	assert.deepEqual([w.book.trainOf("acme", CODE)?.heads, w.book.read("acme")[0]?.file.states[0]?.train], [[SHA_A], "2026-11-06-z"]);
});

test("RV-F002: a train that does not take the notice leaves the integrator to tell it, and the answer says so", async () => {
	const { w } = await world();
	deliver.ok = false;
	try {
		const out = await receive(w);
		assert.match(out.text, new RegExp(`It joined train ${CODE}[^]*the train \\(session ${TRAIN}\\) could not be told: tell it yourself to assemble car T-16 in round 1\\.`));
	} finally { deliver.ok = true; }
	assert.deepEqual(w.book.trainOf("acme", CODE)?.heads, [SHA_A, SHA_B]);
});

test("RV-F001: after an sb server restart and before the reopen, a receipt of a car outside the manifest is refused with the way back; a car of the manifest is taken", async () => {
	const { w } = await world();
	w.opens.set(`acme/${CODE}`, { main: TRAIN, sender: INTEG, pane: "wA:p2", train: { project: "acme", code: CODE }, kept: { base: "develop", heads: [SHA_A], url: PUBLIC_URL } });
	const book = new CarBook(w.deps as never);
	w.cars.book = book;
	(w as { book: CarBook }).book = book;
	await book.restored;
	assert.equal(book.trainOf("acme", CODE), undefined);
	book.noteForward({ fwd: "f".repeat(16), from: COORD, to: [INTEG], text: slipBlock(JOINED) });
	await refused(receive(w), `sb: sb server restarted; reopen train ${CODE} first, then receive this car`);
	assert.equal(book.read("acme").length, 0, "nothing received");
	// A car of the manifest the open's row keeps rides the train once it is reopened: taken.
	book.noteForward({ fwd: "a".repeat(16), from: COORD, to: [INTEG], text: slipBlock({ head: SHA_A }) });
	assert.match((await trainCar(integratorDeps(w), { car: "T-15", state: "received", train: CODE, departs: "next", project: "acme" }, ctx(forwardEntry(COORD, slipBlock({ head: SHA_A }))))).text, /^Car T-15 is received\./);
	// A train that ended is past forming, restart or not.
	board(w, [step(1, "assemble", "completed")]);
	await refused(receive(w), `sb: train ${CODE} already assembled; receive this car for the next train`);
	// Another integrator's open is that integrator's: received as before.
	w.opens.set(`acme/${CODE}`, { main: TRAIN, sender: "sess-integ-9", pane: "wA:p2", train: { project: "acme", code: CODE }, kept: { base: "develop", heads: [SHA_A], url: PUBLIC_URL } });
	assert.match((await receive(w)).text, /^Car T-16 is received\./);
});

test("RV-F003: a train that registered and has written no board yet refuses the join: whether it assembled cannot be told", async () => {
	const { w } = await world();
	await trainSecret(w);
	await refused(receive(w), `sb: train ${CODE} runs and has written no board yet, so whether it ran its round-1 assemble cannot be told: try again once its board shows its steps, or receive this car for the next train`);
	assert.deepEqual(w.book.trainOf("acme", CODE)?.heads, [SHA_A]);
	board(w, [step(1, "hold", "in_progress")]);
	assert.match((await receive(w)).text, /^Car T-16 is received\./);
});

test("RV-F004: a car of the manifest returned at round 1, its assemble still pending, leaves the train forming: a car still joins", async () => {
	const { w } = await world();
	w.book.noteForward({ fwd: "a".repeat(16), from: COORD, to: [INTEG], text: slipBlock({ head: SHA_A }) });
	await trainCar(integratorDeps(w), { car: "T-15", state: "received", train: CODE, departs: "next", project: "acme" }, ctx(forwardEntry(COORD, slipBlock({ head: SHA_A }))));
	writeBoard(w.stateDir, { v: 1, project: "acme", app: "web", code: CODE, writer: { session: TRAIN, pid: 4242, started: "2026-11-07T06:00:00.000Z" }, updated: "2026-11-07T07:00:00.000Z", round: 1, cars: [], steps: [step(1, "assemble", "pending")], removed: [{ ticket: "T-15", why: "accept owed", head: SHA_A }] });
	const secret = await trainSecret(w);
	assert.equal((await w.call({ cmd: "cars-set", secret, state: "returned", car: { project: "acme", app: "web", head: SHA_A }, fields: { reason: "accept owed" } }))?.ok, true);
	assert.match((await receive(w)).text, /^Car T-16 is received\./);
	assert.deepEqual(w.book.trainOf("acme", CODE)?.heads, [SHA_A, SHA_B]);
});

test("RV-F005: another integrator's receipt for the train is taken as before and joins nothing", async () => {
	const { w, told } = await world();
	const other = "sess-integ-2";
	w.looks.set(other, { id: other, name: "integ two", role: "main", pane: "wA:p5", workspace: "wA", cwd: w.work, foreground: [555] });
	w.panes.set("wA:p5", { role: "main" });
	w.book.noteForward({ fwd: "c".repeat(16), from: COORD, to: [other], text: slipBlock(JOINED) });
	const deps: CarToolDeps = { ...integratorDeps(w), client: w.client(other, 555, "wA:p5") };
	const out = await trainCar(deps, { car: "T-16", state: "received", train: CODE, departs: "next", project: "acme" }, joinedCtx());
	assert.match(out.text, /^Car T-16 is received\.(?!.*joined)/);
	assert.deepEqual([w.book.trainOf("acme", CODE)?.heads, told], [[SHA_A], []]);
});

test("one head sent for two apps before either is answered: each app's own slip is received, checks and all; an app nobody sent is refused", async () => {
	const w = carWorld(); worlds.push(w);
	const send = (head: string, car: string, branch: string) => w.book.noteForward({ fwd: head.slice(0, 16), from: COORD, to: [INTEG], text: slipBlock({ ...JOINED, head, car, branch }) });
	const receiveFor = (head: string, app?: string) => w.integ.set({ car: { project: "acme", head, ...(app ? { app } : {}) }, state: "received", fields: { train: CODE, departs: "next train" } } as never);
	send(SHA_B, "web", "fix/peer"); await receiveFor(SHA_B, "web");
	send(SHA_A, "web", "fix/web"); w.tick(1000); send(SHA_A, "api", "fix/api");
	await refused(receiveFor(SHA_A, "admin"), "app differs");
	await receiveFor(SHA_A, "web");
	const web = w.book.viewOf("acme", "web", SHA_A)!.file;
	assert.deepEqual([web.car.branch, web.clash?.pairs[0]?.head], ["fix/web", SHA_B], "the look before the queue was of this app too");
	await receiveFor(SHA_A, "api");
	assert.equal(w.book.viewOf("acme", "api", SHA_A)!.file.car.branch, "fix/api");
	const w2 = carWorld(); worlds.push(w2);
	for (const car of ["web", "api"]) w2.book.noteForward({ fwd: "f".repeat(16), from: COORD, to: [INTEG], text: slipBlock({ ...JOINED, car }) });
	await w2.integ.set({ car: { project: "acme", head: SHA_B }, state: "received", fields: { train: CODE, departs: "next train" } } as never);
	assert.deepEqual(w2.book.read("acme").map((v) => v.file.app), ["api"], "without an app the newest slip speaks, as before");
});
