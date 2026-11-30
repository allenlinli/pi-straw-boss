import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { createReturnWatch, type ReturnWait } from "../src/carwait.ts";
import { CarBook, type Redelivery } from "../src/server/carbook.ts";
import { savedOf } from "../src/server/carkeep.ts";
import { startCars } from "../src/server/carops.ts";
import { bookPath, carStore, keyPath, type SavedBook } from "../src/server/carstore.ts";
import { type CarView, noticeSatisfied, receivedTold } from "../src/train/cars.ts";
import { type CarCtx, type CarParams, type CarToolDeps, trainCar } from "../src/traincar.ts";
import { carWorld, type CarWorld, COORD, INTEG, repo, startOf, TRAIN } from "./train-car-rig.ts";
import { CODE, SHA_A, SHA_B } from "./train-fixtures.ts";
import { cleanup, forwardEntry, slipBlock } from "./train-guard-rig.ts";

// The car book's saved copy (todo #189, review round 2): the disk keeps the work, never the trust. A restart takes back the tower's forwards and the cars' states as `unconfirmed (restart)`: a car shows its saved states as history and authorizes
// nothing, its notices are pending, and no `dropped` or `landed` comes back. Each saved forward is sent again to its integrator by the tower identity that made it, and only a send the broker confirms that session took makes it a forward the book
// holds; the integrator then sets the car's state again from it. Train opens are not taken back at all. A file that is corrupt or whose seal does not match loads as an empty book, and the copy keeps under one byte cap read and write share.

const worlds: CarWorld[] = [];
const world = () => { const w = carWorld({ store: true }); worlds.push(w); return w; };
afterEach(() => (worlds.splice(0).forEach((w) => w.done()), cleanup()));

type Reply = { ok: boolean; error?: string; [k: string]: unknown } | undefined;
type Sent = "sent" | "failed" | "skip";
const integratorDeps = (w: CarWorld): CarToolDeps => ({ role: () => "main", train: () => undefined, manifest: () => undefined, client: w.integ, home: w.root });
const integratorCtx = (...entries: unknown[]): CarCtx => ({ cwd: "/", sessionManager: { getBranch: () => entries } });
const received = (car = "T-15") => ({ car, state: "received", train: CODE, departs: "next train", project: "acme" }) satisfies CarParams;
const register = (w: CarWorld, session: string, pid: number, pane: string): Promise<Reply> => w.call({ cmd: "cars-register", session, pid, pane, started: startOf(pid) });
const set = (w: CarWorld, secret: unknown, state: string, head: string, fields: Record<string, unknown>): Promise<Reply> => w.call({ cmd: "cars-set", secret, state, car: { project: "acme", app: "web", head }, fields });
const states = (views: readonly CarView[]) => views.map((v) => `${v.file.car.tickets[0]}:${v.file.states.map((s) => s.state).join(",")}${v.unconfirmed ? ` (${v.unconfirmed})` : ""}`).sort();
const logged = (w: CarWorld, event: string) => w.logs.filter((l) => l.startsWith(`${event} `));
const B_SLIP = slipBlock({ tickets: "T-16", head: SHA_B, branch: "fix/t-16" });
/** The sb server starts again on the same folder: a new book on the same store, Herdr, broker and git; `send` plays the tower identity's confirmed send of a forward again. */
async function restart(w: CarWorld, send: (r: Redelivery) => Sent | Promise<Sent> = () => "failed"): Promise<{ book: CarBook; sends: Redelivery[] }> {
	const sends: Redelivery[] = [];
	const book = new CarBook({ ...w.deps, secret: () => `secret-restart-${Math.random()}`, redeliver: async (r: Redelivery) => (sends.push(r), send(r)) } as never);
	w.cars.book = book;
	(w as { book: CarBook }).book = book;
	await book.restored;
	return { book, sends };
}
/** The integrator receives T-15 (head A) for train CODE, opened on a manifest of A and B; B's slip is forwarded too, and not received yet. */
async function riding() {
	const w = world();
	const r = repo(w);
	await w.opened("develop", [SHA_A, SHA_B]);
	w.forwarded();
	w.book.noteForward({ fwd: "d".repeat(16), from: COORD, to: [INTEG], text: B_SLIP, via: "wA" });
	await trainCar(integratorDeps(w), received(), integratorCtx(forwardEntry(COORD)));
	return { w, ...r };
}
/** A saved copy no server wrote: a forward of B's slip to the integrator, and car A received for train CODE, then landed, its notices delivered. */
function forged(w: CarWorld): SavedBook {
	const at = new Date(w.now()).toISOString(), by = { role: "main" as const, name: "integ acme", session: INTEG };
	return {
		v: 2, savedAt: at,
		forwards: [{ fwd: "f".repeat(16), from: COORD, to: [INTEG], text: B_SLIP, at: w.now(), via: "wA" }],
		cars: [{
			project: "acme", key: `web-${SHA_A.slice(0, 12)}.json`,
			file: { v: 1, project: "acme", app: "web", car: { tickets: ["T-15"], branch: "fix/t-15", head: SHA_A }, coordinator: COORD, states: [{ state: "received", at, by, train: CODE, departs: "next" }, { state: "landed", at, by: { role: "train", name: "train", session: TRAIN }, version: "1.0.0", commit: SHA_B }] },
			notice: { v: 1, states: { received: { attempts: [{ at, outcome: "delivered", answer: "socket_delivered" }], deliveredAt: at }, landed: { attempts: [], deliveredAt: at, escalatedAt: at } } },
		}],
	};
}

test("todo #189 R2 (F001-F003): a forward and a receipt in the saved copy authorize nothing until the broker confirms the forward again: no forward, no train, no notice, no landed, and the car shows unconfirmed (restart)", async () => {
	const w = world();
	carStore(w.dir).save(forged(w));
	const { book, sends } = await restart(w);
	await book.redeliverTick();
	assert.equal(sends.length, 1, "the saved forward is sent again");
	assert.equal(book.forwardOf(SHA_B, INTEG), undefined, "an unconfirmed send makes no forward");
	assert.equal(book.forwardOf(SHA_A, INTEG), undefined);
	assert.equal(book.trainOf("acme", CODE), undefined, "no train's open comes from disk");
	assert.deepEqual(book.read("acme"), [], "nothing is in the book as a fact");
	assert.deepEqual(book.pending(), [], "no notice is sent from disk");
	// The integrator's state rests on a forward the book holds, which it does not.
	const integ = await w.integ.ensure();
	assert.match(String((await set(w, integ, "returned", SHA_B, { reason: "x" }))?.error), /no forward by a tower carries head .*is sending this session again the tower's forward of this slip/);
	assert.match(String((await set(w, integ, "returned", SHA_A, { reason: "x" }))?.error), /no forward by a tower carries head/);
	// The train is not one this server opened.
	const shell = (await register(w, TRAIN, 222, "wA:p2"))?.secret;
	assert.match(String((await set(w, shell, "returned", SHA_A, { reason: "x" }))?.error), /this server did not open train/);
	// What the integrator reads: the saved states as history, unconfirmed, with no landed and no notice told (F002, F003).
	const views = await w.integ.read("acme");
	assert.deepEqual(states(views), ["T-15:received (restart)"]);
	assert.equal(views[0]!.notice?.states.received?.deliveredAt, undefined, "a delivered notice on disk is pending");
	assert.equal(views[0]!.notice?.states.received?.attempts.length, 1, "its attempts stay as history");
	assert.equal(views[0]!.notice?.states.landed, undefined);
	// F004: the readers say unconfirmed, never a missing or a passing state.
	for (const words of [noticeSatisfied(views, ["T-15"], "landed"), receivedTold(views, { app: "web", head: SHA_A, ticket: "T-15" })]) assert.match(words.join(), /car T-15 is unconfirmed \(restart\)/);
});

test("todo #189 R2 (F001): a send again that the broker confirms makes the forward the book's; the integrator receives the car again from it, which replaces the unconfirmed history; a train is the book's again only through its open", async () => {
	const { w } = await riding();
	let tries = 0;
	const { book, sends } = await restart(w, () => (++tries <= 2 ? "failed" : "sent"));
	await book.redeliverTick();
	assert.equal(book.forwardOf(SHA_A, INTEG), undefined, "not confirmed yet");
	await book.redeliverTick();
	const a = sends.find((s) => s.text.includes(SHA_A))!;
	assert.deepEqual([a.via, a.to, a.fwd, a.from], ["wA", INTEG, "e".repeat(16), COORD], "the tower identity of the forward sends it to its integrator, stamped as the forward was");
	assert.match(a.text, /sb server restarted at .*set its state again/);
	assert.equal(book.forwardOf(SHA_A, INTEG)?.from, COORD, "a confirmed send is a forward the book holds");
	assert.deepEqual(book.forwardOf(SHA_A, INTEG)?.to, [INTEG]);
	assert.ok(book.forwardOf(SHA_B, INTEG), "the forward of a car not yet received comes back the same way");
	assert.deepEqual(states(await w.integ.read("acme")), ["T-15:received (restart)"]);
	// The integrator sets the car received again from the forward it was sent again: the car is the book's, and its history goes.
	const out = await trainCar(integratorDeps(w), received(), integratorCtx(forwardEntry(COORD), forwardEntry(COORD, a.text)));
	assert.match(out.text, /^Car T-15 is received\./);
	assert.deepEqual(states(await w.integ.read("acme")), ["T-15:received"]);
	assert.equal(book.pending().length, 1, "its received notice is sent again");
	// The train sets nothing until the tower notes its open again (a repeated open reads no remote).
	const shell = (await register(w, TRAIN, 222, "wA:p2"))?.secret;
	assert.match(String((await set(w, shell, "returned", SHA_A, { reason: "x" }))?.error), /this server did not open train .*opens it again/);
	book.noteTrain({ project: "acme", code: CODE, session: TRAIN, pane: "wA:p2", integrator: INTEG, base: "develop", heads: [SHA_A, SHA_B] });
	assert.match(String((await set(w, shell, "landed", SHA_A, { version: "1", commit: SHA_B }))?.error), /remote of project acme was not read/, "landed is checked only against a remote a confirmed open read (F006)");
	assert.equal((await set(w, shell, "returned", SHA_A, { reason: "unit red" }))?.ok, true);
});

test("todo #189 R2: the forward of a car that ended before the restart is not sent again, and a recipient the server's towers own is skipped", async () => {
	const { w } = await riding();
	const shell = (await register(w, TRAIN, 222, "wA:p2"))?.secret;
	assert.equal((await set(w, shell, "returned", SHA_A, { reason: "unit red" }))?.ok, true);
	const { book, sends } = await restart(w, (r) => (r.to === INTEG ? "sent" : "skip"));
	await book.redeliverTick();
	assert.deepEqual(sends.map((s) => s.fwd), ["d".repeat(16)], "only B's forward goes again");
	assert.equal(book.forwardOf(SHA_A, INTEG), undefined);
	assert.deepEqual(states(await w.integ.read("acme")), ["T-15:received,returned (restart)"]);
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
	const cap = 64 * 1024, store = carStore(w.dir, cap), big = (i: number) => `${slipBlock({ tickets: `T-${i}`, head: (i.toString(16).padStart(2, "0")).repeat(20) })}\n${"x".repeat(9000)}`;
	const forwards = Array.from({ length: 20 }, (_, i) => ({ fwd: i.toString(16).padStart(16, "0"), from: COORD, to: [INTEG], slips: [], text: big(i), at: w.now() + i }));
	const saved = savedOf(w.now() + 30, { forwards, lives: [], unconfirmed: [], redeliveries: [] }, cap);
	assert.ok(Buffer.byteLength(JSON.stringify(saved)) < cap - 1024, "the copy fits under the cap with its envelope");
	assert.ok(saved.forwards.length > 0 && saved.forwards.length < 20);
	assert.equal(saved.forwards.at(-1)!.fwd, (19).toString(16).padStart(16, "0"), "the newest are kept");
	store.save(saved);
	const before = readFileSync(bookPath(w.dir), "utf8");
	assert.throws(() => store.save({ ...saved, forwards: forwards.map(({ slips: _s, ...f }) => f) }), /bytes, more than/);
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
	w.book.noteForward({ fwd: "c".repeat(16), from: COORD, to: [INTEG], text: slipBlock({ tickets: "T-17", head: "c".repeat(40) }), via: "wA" });
	w.book.flush();
	assert.equal(w.book.forwardOf(SHA_B, INTEG), undefined);
	assert.equal(w.book.read("acme").length, 1, "an ended car is kept three days");
	w.tick(3 * 24 * 3600_000);
	w.book.noteForward({ fwd: "b".repeat(16), from: COORD, to: [INTEG], text: slipBlock({ tickets: "T-18", head: "d".repeat(40) }), via: "wA" });
	w.book.flush();
	assert.deepEqual(w.book.read("acme"), []);
	assert.equal(w.book.trainOf("acme", CODE), undefined);
	const saved = carStore(w.dir).load().book as SavedBook;
	assert.deepEqual([saved.cars.length, saved.forwards.map((f) => f.fwd)], [0, ["b".repeat(16)]]);
});

test("todo #189 R2: a tampered or corrupt copy loads as an empty book with a log line, and the next save writes a good one", async () => {
	const { w } = await riding();
	w.book.flush();
	const file = bookPath(w.dir), text = readFileSync(file, "utf8");
	writeFileSync(file, text.replaceAll(COORD, "sess-coord-9"));
	let { book, sends } = await restart(w);
	await book.redeliverTick();
	assert.deepEqual([sends.length, (await w.integ.read("acme")).length], [0, 0]);
	assert.match(logged(w, "cars-store-refused").join("\n"), /seal/);
	for (const junk of ["{not json", "", "null", '{"v":2,"mac":"00","book":"{"}', '{"v":1}', "\u0000\u0001"]) {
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
	w.book.flush();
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

test("todo #189 R2 (F001): the server sends a saved forward again through towers.post as the tower identity of its workspace, stamped as a forward, under a delivery id of its own and confirmed; a session its towers own gets none", async () => {
	const w = world();
	const saved = forged(w);
	saved.forwards.push({ fwd: "a".repeat(16), from: COORD, to: ["sb-tower-wb"], text: slipBlock({ tickets: "T-19", head: "9".repeat(40) }), at: w.now(), via: "wA" });
	carStore(w.dir).save(saved);
	const posts: unknown[][] = [], stops: (() => void)[] = [];
	const towers = { owns: (id: string) => id.startsWith("sb-tower-"), post: async (...args: unknown[]) => (posts.push(args), true) };
	const cars = startCars({ slot: { stateDir: w.stateDir, dir: w.dir, herdr: "/nowhere", primary: true, hash: "0".repeat(16), slot8: "0".repeat(8) }, run: async () => "{}", now: w.now, client: () => undefined, startOf, log: () => undefined, stops, towers: () => towers as never, over: { look: w.deps.look, paneOf: w.deps.paneOf, git: w.deps.git, exists: w.deps.exists } as never });
	try {
		await cars.book.redeliverTick();
		assert.equal(posts.length, 1, "the tower identity's own recipient is skipped");
		const [via, to, text, kind, stamp, confirm] = posts[0]!;
		assert.deepEqual([via, to, kind, confirm], ["wA", [INTEG], "tower_reply", true]);
		assert.match(String(text), /sb server restarted at[^]*car: web \| tickets: T-16/);
		assert.equal((stamp as { fwd: string }).fwd, "f".repeat(16));
		assert.equal((stamp as { fwdFrom: string }).fwdFrom, COORD);
		assert.match((stamp as { dlv: string }).dlv, /^[0-9a-f]{16}$/);
		assert.equal(cars.book.forwardOf(SHA_B, INTEG)?.from, COORD, "confirmed, it is a forward of the book");
		await cars.book.redeliverTick();
		assert.equal(posts.length, 1, "a confirmed send is not made again");
	} finally { stops.forEach((stop) => stop()); }
});
