import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { createReturnWatch, type ReturnWait } from "../src/carwait.ts";
import { fieldsOf } from "../src/header.ts";
import { CarBook } from "../src/server/carbook.ts";
import { savedOf } from "../src/server/carkeep.ts";
import { CarNotices, type Intercom } from "../src/server/carnotices.ts";
import { startCars } from "../src/server/carops.ts";
import { MAX_RESTART_RECIPIENTS, RestartTeller } from "../src/server/carresend.ts";
import { bookPath, carStore, keyPath, type SavedBook } from "../src/server/carstore.ts";
import { type CarView, noticeSatisfied, receivedTold } from "../src/train/cars.ts";
import { type CarCtx, type CarParams, type CarToolDeps, trainCar } from "../src/traincar.ts";
import { carWorld, type CarWorld, COORD, INTEG, repo, startOf, TRAIN } from "./train-car-rig.ts";
import { CODE, SHA_A, SHA_B, SHA_C } from "./train-fixtures.ts";
import { cleanup, forwardEntry, slipBlock } from "./train-guard-rig.ts";

// The car book's saved copy (todo #189, review round 3): a restart produces a resend list, not restored trust. The start sends each coordinator of a car held before it (received and not ended, or forwarded and not set yet) one notice listing its
// slips to send again, oldest first, and each integrator one notice that those cars show as unconfirmed until then. Nothing is forwarded by the server, and nothing in the copy authorizes anything: a car shows its saved states as history,
// `unconfirmed (restart)`, its notices are pending, and no `dropped` or `landed` comes back. The coordinator's resend and the tower's forward set everything again. A copy that is corrupt, whose seal does not match, or that is no regular file
// loads as an empty book, and the copy keeps under one byte cap read and write share.

const worlds: CarWorld[] = [];
const world = () => { const w = carWorld({ store: true }); worlds.push(w); return w; };
afterEach(() => (worlds.splice(0).forEach((w) => w.done()), cleanup()));

type Reply = { ok: boolean; error?: string; [k: string]: unknown } | undefined;
const COORD2 = "sess-coord-2", SERVER = "sb-server-00000000";
const integratorDeps = (w: CarWorld): CarToolDeps => ({ role: () => "main", train: () => undefined, manifest: () => undefined, client: w.integ, home: w.root });
const integratorCtx = (...entries: unknown[]): CarCtx => ({ cwd: "/", sessionManager: { getBranch: () => entries } });
const received = (car = "T-15") => ({ car, state: "received", train: CODE, departs: "next train", project: "acme" }) satisfies CarParams;
const register = (w: CarWorld, session: string, pid: number, pane: string): Promise<Reply> => w.call({ cmd: "cars-register", session, pid, pane, started: startOf(pid) });
const set = (w: CarWorld, secret: unknown, state: string, head: string, fields: Record<string, unknown>): Promise<Reply> => w.call({ cmd: "cars-set", secret, state, car: { project: "acme", app: "web", head }, fields });
const states = (views: readonly CarView[]) => views.map((v) => `${v.file.car.tickets[0]}:${v.file.states.map((s) => s.state).join(",")}${v.unconfirmed ? ` (${v.unconfirmed})` : ""}`).sort();
const logged = (w: CarWorld, event: string) => w.logs.filter((l) => l.startsWith(`${event} `));
const B_SLIP = slipBlock({ tickets: "T-16", head: SHA_B, branch: "fix/t-16" });
const C_SLIP = slipBlock({ tickets: "T-17", head: SHA_C, branch: "fix/t-17", coordinator: COORD2 });

class FakeIntercom implements Intercom {
	sessions: { id: string }[] = [{ id: COORD }, { id: COORD2 }, { id: INTEG }];
	sent: { to: string; text: string; messageId?: string }[] = [];
	listSessions = async () => this.sessions as never;
	send = async (to: string, options: { text: string; messageId?: string }) => (this.sent.push({ to, text: options.text, ...(options.messageId ? { messageId: options.messageId } : {}) }), { id: options.messageId ?? "m", delivered: true, delivery: "socket_delivered" as const });
	to(id: string) { return this.sent.filter((s) => s.to === id); }
}
/** The sb server starts again on the same folder: a new book on the same store, Herdr and git, and a sender of its notices on a fake broker. */
async function restart(w: CarWorld, ic = new FakeIntercom()) {
	const book = new CarBook({ ...w.deps, secret: () => `secret-restart-${Math.random()}` } as never);
	w.cars.book = book;
	(w as { book: CarBook }).book = book;
	await book.restored;
	const sender = new CarNotices({ book, now: w.now, intercom: () => ic, tower: (ws) => `sb-tower-${ws.toLowerCase()}`, restart: new RestartTeller({ notices: book.restartNotices(), server: SERVER, now: w.now }) });
	return { book, ic, sender };
}
/** B's slip is forwarded to the integrator first and not set; a minute later the integrator receives T-15 (head A) for train CODE; a minute after that a second coordinator's T-17 (head C) is forwarded. */
async function riding() {
	const w = world();
	const r = repo(w);
	await w.opened("develop", [SHA_A, SHA_B]);
	w.book.noteForward({ fwd: "d".repeat(16), from: COORD, to: [INTEG], text: B_SLIP });
	w.tick(60_000);
	w.forwarded();
	await trainCar(integratorDeps(w), received(), integratorCtx(forwardEntry(COORD)));
	w.tick(60_000);
	w.book.noteForward({ fwd: "c".repeat(16), from: COORD2, to: [INTEG], text: C_SLIP });
	w.book.flush();
	return { w, ...r };
}
/** A saved copy no server wrote: a forward of B's slip to the integrator, and car A received for train CODE, then landed, its notices delivered. */
function forged(w: CarWorld): SavedBook {
	const at = new Date(w.now()).toISOString(), by = { role: "main" as const, name: "integ acme", session: INTEG };
	return {
		v: 3, savedAt: at,
		forwards: [{ fwd: "f".repeat(16), from: COORD, to: [INTEG], at: w.now(), slips: [{ app: "web", tickets: ["T-16"], head: SHA_B, coordinator: COORD }] }],
		cars: [{
			project: "acme", key: `web-${SHA_A.slice(0, 12)}.json`,
			file: { v: 1, project: "acme", app: "web", car: { tickets: ["T-15"], branch: "fix/t-15", head: SHA_A }, coordinator: COORD, states: [{ state: "received", at, by, train: CODE, departs: "next" }, { state: "landed", at, by: { role: "train", name: "train", session: TRAIN }, version: "1.0.0", commit: SHA_B }] },
			notice: { v: 1, states: { received: { attempts: [{ at, outcome: "delivered", answer: "socket_delivered" }], deliveredAt: at }, landed: { attempts: [], deliveredAt: at, escalatedAt: at } } },
		}],
	};
}

test("todo #189 R3: a restart sends each coordinator one resend list of its slips held before it, oldest first, and each integrator one notice that they show unconfirmed until then; both go once, stamped from the sb server", async () => {
	const { w } = await riding();
	const { ic, sender } = await restart(w);
	await sender.tick();
	const [coord] = ic.to(COORD), [coord2] = ic.to(COORD2), [integ] = ic.to(INTEG);
	assert.deepEqual([ic.to(COORD).length, ic.to(COORD2).length, ic.to(INTEG).length, ic.sent.length], [1, 1, 1, 3]);
	for (const sent of ic.sent) {
		const fields = fieldsOf(sent.text)!;
		assert.deepEqual([fields.kind, fields.id, fields.scope, fields.reply, fields.fwd], ["car_notice", SERVER, "session", "none", undefined], "a notice of the sb server, never a forward");
	}
	assert.match(coord!.text, /sb restarted at \S+; these 2 car slips were held before it and must be resent in this order:/);
	assert.match(coord!.text, /1\. web \| tickets: T-16 \| head bbbbbbbbbbbb \| for sess-integ-1 \(forwarded/);
	assert.match(coord!.text, /2\. web \| tickets: T-15 \| head aaaaaaaaaaaa \| for sess-integ-1 \(received/);
	assert.ok(coord!.text.indexOf("T-16") < coord!.text.indexOf("T-15"), "oldest first");
	assert.match(coord2!.text, /these 1 car slips[^]*1\. web \| tickets: T-17 \| head cccccccccccc \| for sess-integ-1/);
	assert.match(integ!.text, /3 cars you held before the restart will be resent by their coordinators; they show as unconfirmed until then/);
	assert.ok(integ!.text.indexOf("T-16") < integ!.text.indexOf("T-15") && integ!.text.indexOf("T-15") < integ!.text.indexOf("T-17"));
	await sender.tick();
	assert.equal(ic.sent.length, 3, "each goes once");
});

test("todo #189 R3: nothing is forwarded automatically; the coordinator's resend and the tower's forward set the car again, and a train is the book's again only through its open", async () => {
	const { w } = await riding();
	const { book, ic, sender } = await restart(w);
	await sender.tick();
	assert.equal(book.forwardOf(SHA_A, INTEG), undefined, "no forward comes from disk");
	assert.equal(book.forwardOf(SHA_B, INTEG), undefined);
	assert.ok(ic.sent.every((s) => fieldsOf(s.text)?.kind === "car_notice"), "the server sends notices only");
	await assert.rejects(w.integ.set({ state: "returned", car: { project: "acme", app: "web", head: SHA_B }, fields: { reason: "x" } }), /no forward by a tower carries head [^]*sent each coordinator the list of its slips to send again/);
	assert.deepEqual(states(await w.integ.read("acme")), ["T-15:received (restart)"]);
	// The coordinator sends T-15's slip again, the tower forwards it, and the integrator receives it again: the car is the book's, its history goes.
	w.forwarded();
	const out = await trainCar(integratorDeps(w), received(), integratorCtx(forwardEntry(COORD)));
	assert.match(out.text, /^Car T-15 is received\./);
	assert.deepEqual(states(await w.integ.read("acme")), ["T-15:received"]);
	assert.equal(book.pending().length, 1, "its received notice is sent again");
	// The train sets nothing until the tower notes its open again, and a repeated open reads no remote, so landed waits (F006).
	const shell = (await register(w, TRAIN, 222, "wA:p2"))?.secret;
	assert.match(String((await set(w, shell, "returned", SHA_A, { reason: "x" }))?.error), /this server did not open train .*opens it again/);
	book.noteTrain({ project: "acme", code: CODE, session: TRAIN, pane: "wA:p2", integrator: INTEG, base: "develop", heads: [SHA_A, SHA_B] });
	assert.match(String((await set(w, shell, "landed", SHA_A, { version: "1", commit: SHA_B }))?.error), /remote of project acme was not read/);
	assert.equal((await set(w, shell, "returned", SHA_A, { reason: "unit red" }))?.ok, true);
});

test("todo #189 R3: a forged copy can change only the text of a list: no forward, no train, no notice, no landed, its cars unconfirmed, a recipient that is no session id dropped, and the recipients capped", async () => {
	const w = world();
	const saved = forged(w);
	saved.forwards.push({ fwd: "a".repeat(16), from: COORD, to: ["not a session"], at: w.now(), slips: [{ app: "web", tickets: ["T-19"], head: "9".repeat(40) }] });
	carStore(w.dir).save(saved);
	const { book, ic, sender } = await restart(w);
	assert.equal(book.forwardOf(SHA_B, INTEG), undefined);
	assert.equal(book.forwardOf(SHA_A, INTEG), undefined);
	assert.equal(book.trainOf("acme", CODE), undefined, "no train's open comes from disk");
	assert.deepEqual(book.read("acme"), [], "nothing is in the book as a fact");
	assert.deepEqual(book.pending(), [], "no notice of a car state is sent from disk");
	const notices = book.restartNotices();
	assert.deepEqual(notices.map((n) => `${n.role}:${n.to}`), [`coordinator:${COORD}`, `integrator:${INTEG}`], "only session ids are told");
	assert.match(logged(w, "cars-restore-dropped").join("\n"), /recipient «not a session» is not a session id/);
	// The landed car is not listed (it ended), the forwarded B is.
	assert.match(notices.find((n) => n.to === COORD)!.text, /these 1 car slips[^]*T-16/);
	assert.doesNotMatch(notices.find((n) => n.to === COORD)!.text, /T-15/);
	await sender.tick();
	assert.ok(ic.sent.every((s) => fieldsOf(s.text)?.kind === "car_notice" && fieldsOf(s.text)?.fwd === undefined));
	const integ = await w.integ.ensure();
	assert.match(String((await set(w, integ, "returned", SHA_B, { reason: "x" }))?.error), /no forward by a tower carries head/);
	const shell = (await register(w, TRAIN, 222, "wA:p2"))?.secret;
	assert.match(String((await set(w, shell, "returned", SHA_A, { reason: "x" }))?.error), /this server did not open train/);
	const views = await w.integ.read("acme");
	assert.deepEqual(states(views), ["T-15:received (restart)"]);
	assert.equal(views[0]!.notice?.states.received?.deliveredAt, undefined, "a delivered notice on disk is pending");
	assert.equal(views[0]!.notice?.states.received?.attempts.length, 1, "its attempts stay as history");
	assert.equal(views[0]!.notice?.states.landed, undefined);
	for (const words of [noticeSatisfied(views, ["T-15"], "landed"), receivedTold(views, { app: "web", head: SHA_A, ticket: "T-15" })]) assert.match(words.join(), /car T-15 is unconfirmed \(restart\)/);
	// A copy that names any number of sessions is told to at most the cap of each role.
	for (let i = 0; i < MAX_RESTART_RECIPIENTS + 10; i++) saved.forwards.push({ fwd: i.toString(16).padStart(16, "0"), from: `sess-c-${i}`, to: [`sess-i-${i}`], at: w.now() - i, slips: [{ app: "web", tickets: [`X-${i}`], head: "8".repeat(40) }] });
	carStore(w.dir).save(saved);
	const many = (await restart(w)).book.restartNotices();
	assert.deepEqual([many.filter((n) => n.role === "coordinator").length, many.filter((n) => n.role === "integrator").length], [MAX_RESTART_RECIPIENTS, MAX_RESTART_RECIPIENTS]);
	assert.match(logged(w, "cars-restart-capped").join("\n"), /"role":"coordinator","left":11[^]*"role":"integrator","left":11/);
});

test("todo #189 R3 (F005): a FIFO at the copy's path or the key's does not hang the start: the file is opened without blocking and refused as no regular file", async () => {
	const w = world();
	const load = () => spawnSync(process.execPath, ["--input-type=module", "-e", `import { carStore } from ${JSON.stringify(new URL("../src/server/carstore.ts", import.meta.url).href)}; process.stdout.write(JSON.stringify(carStore(${JSON.stringify(w.dir)}).load()));`], { encoding: "utf8", timeout: 15_000 });
	mkdirSync(dirname(bookPath(w.dir)), { recursive: true });
	spawnSync("mkfifo", [bookPath(w.dir)]);
	let r = load();
	assert.equal(r.signal, null, "the load returned");
	assert.match(r.stdout, /not a regular file/);
	rmSync(bookPath(w.dir));
	carStore(w.dir).save(forged(w));
	rmSync(keyPath(w.dir));
	spawnSync("mkfifo", [keyPath(w.dir)]);
	r = load();
	assert.equal(r.signal, null, "the load returned");
	assert.match(r.stdout, /no seal key/);
	rmSync(keyPath(w.dir));
	rmSync(bookPath(w.dir));
	spawnSync("mkfifo", [bookPath(w.dir)]);
	const { book } = await restart(w);
	assert.deepEqual([book.read("acme"), book.restartNotices()], [[], []]);
	assert.match(logged(w, "cars-store-refused").join("\n"), /not a regular file/);
});

test("todo #189 R2 (F004): the integrator's wait sees an unconfirmed car and keeps waiting for it alone; a car the book does not hold at all is still handed to the tower", async () => {
	const at = "2026-11-07T08:00:00.000Z", by = { role: "main" as const, name: "integ", session: INTEG };
	// The integrator dropped T-15 after its train was gone; the restart keeps no dropped, so the unconfirmed history shows its receipt alone.
	const file = (ticket: string, head: string) => ({ v: 1 as const, project: "acme", app: "web", car: { tickets: [ticket], branch: "b", head }, coordinator: COORD, states: [{ state: "received" as const, at, by, train: CODE, departs: "next" }] });
	const views: CarView[] = [{ file: file("T-15", SHA_A), notice: { v: 1, states: { received: { attempts: [] } } }, unconfirmed: "restart" }];
	const waits: ReturnWait[] = [], calls: string[] = [];
	const watch = createReturnWatch({ session: () => INTEG, now: () => Date.parse(at), waits, read: async () => views, callTower: async (text) => void calls.push(text) });
	for (const [ticket, head] of [["T-15", SHA_A], ["T-16", SHA_B]] as const) watch.add({ state: "dropped", project: "acme", app: "web", head, ticket, coordinator: COORD, at, line: `dropped: ${ticket}` });
	await watch.tick();
	assert.equal(calls.length, 1);
	assert.match(calls[0]!, /^car T-16 is dropped/);
	assert.equal(watch.size(), 1, "T-15 is still waited for");
	await watch.tick();
	assert.equal(calls.length, 1, "and not handed while it is unconfirmed");
});

test("todo #189 R2 (F005): one byte cap holds for the write and the read: the save keeps the newest records that fit, a copy over it is never written, and a file or key over it is refused without being read whole", async () => {
	const w = world();
	const cap = 64 * 1024, store = carStore(w.dir, cap), slips = (i: number) => [{ app: "web", tickets: Array.from({ length: 20 }, (_, k) => `T-${i}-${k}-${"x".repeat(40)}`), head: i.toString(16).padStart(2, "0").repeat(20), branch: "b" }];
	const forwards = Array.from({ length: 200 }, (_, i) => ({ fwd: i.toString(16).padStart(16, "0"), from: COORD, to: [INTEG], slips: slips(i), at: w.now() + i }));
	const saved = savedOf(w.now() + 300, { forwards, lives: [], unconfirmed: [], held: [] }, cap);
	assert.ok(Buffer.byteLength(JSON.stringify(saved)) < cap - 1024, "the copy fits under the cap with its envelope");
	assert.ok(saved.forwards.length > 0 && saved.forwards.length < 200);
	assert.equal(saved.forwards.at(-1)!.fwd, (199).toString(16).padStart(16, "0"), "the newest are kept");
	store.save(saved);
	const before = readFileSync(bookPath(w.dir), "utf8");
	assert.throws(() => store.save({ ...saved, forwards: forwards.map((f) => ({ ...f, slips: f.slips.map(({ branch: _b, ...s }) => s) })) }), /bytes, more than/);
	assert.equal(readFileSync(bookPath(w.dir), "utf8"), before, "the copy over the cap is not written");
	writeFileSync(bookPath(w.dir), `${before}${" ".repeat(cap)}`);
	assert.match(String(store.load().refused), /more than 65536/);
	writeFileSync(bookPath(w.dir), before);
	writeFileSync(keyPath(w.dir), "a".repeat(10_000));
	assert.match(String(store.load().refused), /no seal key/);
});

test("todo #189 R2 (F005): the book reclaims what aged out of its memory: an ended car three days after its end, a forward a day after it was made, a train three days after its open with no car of its own", async () => {
	const { w } = await riding();
	const shell = (await register(w, TRAIN, 222, "wA:p2"))?.secret;
	assert.equal((await set(w, shell, "returned", SHA_A, { reason: "unit red" }))?.ok, true);
	w.tick(25 * 3600_000);
	w.book.noteForward({ fwd: "c".repeat(16), from: COORD, to: [INTEG], text: slipBlock({ tickets: "T-17", head: "c".repeat(40) }) });
	w.book.flush();
	assert.equal(w.book.forwardOf(SHA_B, INTEG), undefined);
	assert.equal(w.book.read("acme").length, 1, "an ended car is kept three days");
	w.tick(3 * 24 * 3600_000);
	w.book.noteForward({ fwd: "b".repeat(16), from: COORD, to: [INTEG], text: slipBlock({ tickets: "T-18", head: "d".repeat(40) }) });
	w.book.flush();
	assert.deepEqual(w.book.read("acme"), []);
	assert.equal(w.book.trainOf("acme", CODE), undefined);
	const saved = carStore(w.dir).load().book as SavedBook;
	assert.deepEqual([saved.cars.length, saved.forwards.map((f) => f.fwd)], [0, ["b".repeat(16)]]);
});

test("todo #189 R2: a tampered or corrupt copy loads as an empty book with a log line and no list, and the next save writes a good one", async () => {
	const { w } = await riding();
	const file = bookPath(w.dir), text = readFileSync(file, "utf8");
	writeFileSync(file, text.replaceAll(COORD, "sess-coord-9"));
	let { book } = await restart(w);
	assert.deepEqual([book.restartNotices().length, (await w.integ.read("acme")).length], [0, 0]);
	assert.match(logged(w, "cars-store-refused").join("\n"), /seal/);
	for (const junk of ["{not json", "", "null", '{"v":3,"mac":"00","book":"{"}', '{"v":1}', "\u0000\u0001"]) {
		writeFileSync(file, junk);
		({ book } = await restart(w));
		assert.deepEqual(await w.integ.read("acme"), [], JSON.stringify(junk));
	}
	assert.equal(logged(w, "cars-store-refused").length, 7);
	w.forwarded();
	book.flush();
	assert.ok(carStore(w.dir).load().book, "the next save is a good copy");
});

test("todo #189 R2: the copy is private and whole (folder 700, file 600, no temp file), a missing one is no refusal, and the journal under the trainboard is never read back", async () => {
	const { w } = await riding();
	const file = bookPath(w.dir);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(statSync(keyPath(w.dir)).mode & 0o777, 0o600);
	assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
	assert.deepEqual(readdirSync(dirname(file)).filter((n) => n.endsWith(".tmp")), []);
	const cars = join(w.stateDir, "trainboard", "acme", "cars"), name = `web-${SHA_A.slice(0, 12)}.json`;
	const car = JSON.parse(readFileSync(join(cars, name), "utf8"));
	writeFileSync(join(cars, `web-${SHA_B.slice(0, 12)}.json`), `${JSON.stringify({ ...car, car: { ...car.car, head: SHA_B, tickets: ["T-16"] } })}\n`);
	await restart(w);
	assert.deepEqual(states(await w.integ.read("acme")), ["T-15:received (restart)"]);
	const fresh = world();
	assert.equal(existsSync(bookPath(fresh.dir)), false);
	mkdirSync(dirname(bookPath(fresh.dir)), { recursive: true });
	await restart(fresh);
	assert.deepEqual(logged(fresh, "cars-store-refused"), []);
});

test("todo #189 R3: the server's start wires the list to its notice sender, stamped from its own intercom id, and nothing else goes out", async () => {
	const { w } = await riding();
	const ic = new FakeIntercom(), stops: (() => void)[] = [];
	const cars = startCars({ slot: { stateDir: w.stateDir, dir: w.dir, herdr: "/nowhere", primary: true, hash: "0".repeat(16), slot8: "0".repeat(8) }, run: async () => "{}", now: w.now, client: () => ic as never, startOf, log: () => undefined, stops, over: { look: w.deps.look, paneOf: w.deps.paneOf, git: w.deps.git, exists: w.deps.exists } as never });
	try {
		await cars.notices.tick();
		assert.deepEqual(ic.sent.map((s) => s.to).sort(), [COORD, COORD2, INTEG]);
		assert.ok(ic.sent.every((s) => fieldsOf(s.text)?.id === SERVER && fieldsOf(s.text)?.from === "straw boss"));
		assert.equal(cars.book.forwardOf(SHA_B, INTEG), undefined);
	} finally { stops.forEach((stop) => stop()); }
});
