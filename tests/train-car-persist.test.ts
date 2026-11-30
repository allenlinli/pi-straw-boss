import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { CarBook } from "../src/server/carbook.ts";
import { CarNotices, type Intercom } from "../src/server/carnotices.ts";
import { bookPath, carStore, keyPath, type SavedBook } from "../src/server/carstore.ts";
import { noticeSatisfied } from "../src/train/cars.ts";
import { type CarCtx, type CarParams, type CarToolDeps, trainCar } from "../src/traincar.ts";
import { carWorld, type CarWorld, COORD, INTEG, repo, startOf, TRAIN } from "./train-car-rig.ts";
import { CODE, SHA_A, SHA_B } from "./train-fixtures.ts";
import { cleanup, forwardEntry, slipBlock } from "./train-guard-rig.ts";

// The car book's saved copy (todo #189): a restart of the sb server keeps the tower's forwards, the cars' states and notices, and the trains it opened, each checked again when the book is loaded (the slips read again from the text the tower's
// code forwarded, the setters against the forward and the open, a `landed` commit through git on the base's remote branch); a file whose seal does not match, or that cannot be read, loads as an empty book and says why in the log.

const worlds: CarWorld[] = [];
/** A world whose book keeps its saved copy in the server's folder. */
const world = () => { const w = carWorld({ store: true }); worlds.push(w); return w; };
afterEach(() => (worlds.splice(0).forEach((w) => w.done()), cleanup()));

type Reply = { ok: boolean; error?: string; [k: string]: unknown } | undefined;
const integratorDeps = (w: CarWorld): CarToolDeps => ({ role: () => "main", train: () => undefined, manifest: () => undefined, client: w.integ, home: w.root });
const integratorCtx = (...entries: unknown[]): CarCtx => ({ cwd: "/", sessionManager: { getBranch: () => entries } });
const received = (car = "T-15") => ({ car, state: "received", train: CODE, departs: "next train", project: "acme" }) satisfies CarParams;
const register = (w: CarWorld, session: string, pid: number, pane: string): Promise<Reply> => w.call({ cmd: "cars-register", session, pid, pane, started: startOf(pid) });
const set = (w: CarWorld, secret: unknown, state: string, head: string, fields: Record<string, unknown>): Promise<Reply> => w.call({ cmd: "cars-set", secret, state, car: { project: "acme", app: "web", head }, fields });
const states = (book: CarBook) => book.read("acme").map((v) => `${v.file.car.tickets[0]}:${v.file.states.map((s) => s.state).join(",")}`);
const logged = (w: CarWorld, event: string) => w.logs.filter((l) => l.startsWith(`${event} `));
/** The sb server starts again on the same folder: a new book, the same store, the same Herdr, broker and git. */
async function restart(w: CarWorld): Promise<CarBook> {
	const book = new CarBook({ ...w.deps, secret: () => `secret-restart-${Math.random()}` } as never);
	w.cars.book = book;
	(w as { book: CarBook }).book = book;
	await book.restored;
	return book;
}
/** The integrator receives T-15 (head A) for train CODE, which the tower opened on a manifest of A and B; B's slip is forwarded too, but not received yet. */
async function riding() {
	const w = world();
	const r = repo(w);
	await w.opened("develop", [SHA_A, SHA_B]);
	w.forwarded();
	w.book.noteForward({ fwd: "d".repeat(16), from: COORD, to: [INTEG], text: slipBlock({ tickets: "T-16", head: SHA_B, branch: "fix/t-16" }) });
	await trainCar(integratorDeps(w), received(), integratorCtx(forwardEntry(COORD)));
	return { w, ...r };
}
class Delivering implements Intercom {
	sent: { to: string; text: string }[] = [];
	listSessions = async () => [{ id: COORD, name: "coord" }] as never;
	send = async (to: string, o: { text: string; messageId?: string }) => (this.sent.push({ to, text: o.text }), { id: o.messageId ?? "m", delivered: true, delivery: "socket_delivered" as const });
}

test("todo #189: the forwards, the receipt and the train survive a restart: the integrator receives a car forwarded before it and the train sets its car, with no slip sent again", async () => {
	const { w } = await riding();
	const again = await restart(w);
	assert.deepEqual(states(again), ["T-15:received"]);
	assert.equal(again.forwardOf(SHA_A, INTEG)?.from, COORD);
	assert.equal(again.forwardOf(SHA_B, INTEG)?.slip.tickets[0], "T-16");
	const train = again.trainOf("acme", CODE)!;
	assert.deepEqual([train.session, train.integrator, train.base, train.heads, train.url], [TRAIN, INTEG, "develop", [SHA_A, SHA_B], "https://git.example.test/acme.git"]);
	// The integrator's pi holds the secret of the server before: train_car registers again on its own and the receipt of B stands on the forward made before the restart.
	const out = await trainCar(integratorDeps(w), received("T-16"), integratorCtx(forwardEntry(COORD, slipBlock({ tickets: "T-16", head: SHA_B, branch: "fix/t-16" }))));
	assert.match(out.text, /^Car T-16 is received\./);
	// The train's session registers with the new server and sets its car's fate: the server still knows it opened that train for it.
	const shell = (await register(w, TRAIN, 222, "wA:p2"))?.secret;
	assert.equal((await set(w, shell, "returned", SHA_A, { reason: "unit red" }))?.ok, true);
	assert.deepEqual(states(again).sort(), ["T-15:received,returned", "T-16:received"]);
	assert.deepEqual(logged(w, "cars-store-refused"), []);
});

test("todo #189: the land step works after a restart: the train sets landed through git, and a landed state saved before the restart is checked through git again and its notice still sent", async () => {
	const { w, pushed } = await riding();
	await restart(w);
	const shell = (await register(w, TRAIN, 222, "wA:p2"))?.secret;
	assert.equal((await set(w, shell, "landed", SHA_A, { version: "1.2.0", commit: pushed }))?.ok, true);
	// The server goes again before the landed notice is delivered: the landed state comes back once git finds its commit on the base, and the notice goes out.
	const third = await restart(w);
	assert.deepEqual(states(third), ["T-15:received,landed"]);
	assert.match(noticeSatisfied(third.read("acme"), ["T-15"], "landed").join(), /waits for sb to tell sess-coord-1 that car T-15 is landed/);
	const ic = new Delivering();
	await new CarNotices({ book: third, now: w.now, intercom: () => ic, tower: () => "tower" }).tick();
	assert.ok(ic.sent.some((s) => s.to === COORD && /landed in 1\.2\.0/.test(s.text)), "the landed notice is sent after the restart");
	assert.deepEqual(noticeSatisfied(third.read("acme"), ["T-15"], "landed"), [], "the land step passes");
	// And once more: the delivered notice is not sent again.
	const fourth = await restart(w);
	assert.deepEqual(noticeSatisfied(fourth.read("acme"), ["T-15"], "landed"), []);
	assert.deepEqual(fourth.pending().filter((p) => p.entry.state === "landed"), []);
});

test("todo #189: a saved landed whose commit git does not find on the base is dropped at the load, logged, and the train can set landed again", async () => {
	const { w, pushed, local } = await riding();
	// A saved copy sealed with the server's own key, whose landed commit is one only the train's clone has: what a seal cannot vouch for, git does.
	const store = carStore(w.dir);
	w.book.flush();
	const saved = store.load().book as SavedBook;
	const life = saved.cars.find((c) => c.file.car.head === SHA_A)!;
	life.file.states.push({ state: "landed", at: new Date(w.now()).toISOString(), by: { role: "train", name: "train 1106m", session: TRAIN }, version: "9.9.9", commit: local });
	store.save(saved);
	const again = await restart(w);
	assert.deepEqual(states(again), ["T-15:received"]);
	assert.match(logged(w, "cars-restore-dropped").join("\n"), /landed.*T-15.*not on develop/);
	const shell = (await register(w, TRAIN, 222, "wA:p2"))?.secret;
	assert.equal((await set(w, shell, "landed", SHA_A, { version: "1.2.0", commit: pushed }))?.ok, true);
});

test("todo #189: a record the seal covers but the checks do not is dropped and logged, the rest restored: a car whose coordinator is not its forward's sender, a forward with no slip, a train whose remote reads as this computer", async () => {
	const { w } = await riding();
	const store = carStore(w.dir);
	w.book.flush();
	const saved = store.load().book as SavedBook;
	saved.cars[0]!.file.coordinator = "sess-somebody-else";
	saved.forwards.push({ fwd: "c".repeat(16), from: COORD, to: [INTEG], text: "no slip here", at: w.now() });
	saved.trains[0]!.url = "file:///tmp/evil.git";
	store.save(saved);
	const again = await restart(w);
	assert.deepEqual(states(again), [], "the car its forward does not back is not restored");
	assert.equal(again.forwardOf(SHA_B, INTEG)?.from, COORD, "the good forward is");
	assert.equal(again.trainOf("acme", CODE)?.url, undefined, "the train is, without the remote");
	const why = logged(w, "cars-restore-dropped").join("\n");
	assert.match(why, /coordinator/);
	assert.match(why, /slip/);
	assert.match(why, /remote/);
});

test("todo #189: a tampered file is refused whole: the book starts empty and the log says the seal does not match; a file with no key, or one planted beside it, proves nothing either", async () => {
	const { w } = await riding();
	w.book.flush();
	const file = bookPath(w.dir), text = readFileSync(file, "utf8");
	assert.ok(text.includes(COORD));
	writeFileSync(file, text.replaceAll(COORD, "sess-coord-9"));
	const again = await restart(w);
	assert.deepEqual(states(again), []);
	assert.equal(again.forwardOf(SHA_A, INTEG), undefined);
	assert.equal(again.trainOf("acme", CODE), undefined);
	assert.match(logged(w, "cars-store-refused").join("\n"), /seal/);
	// The refusal names the start and what the book lost, and the way back is the forward again.
	const integ = await again.register({ session: INTEG, pid: 111, started: startOf(111), pane: "wA:p1" });
	await assert.rejects(again.set({ secret: integ.secret, state: "returned", car: { project: "acme", head: SHA_B }, fields: { reason: "x" } }), /could not restore its saved book \(.*seal.*\), so a forward made before that may be gone: ask the car's coordinator to send its slip/);
	// Under another key the same file proves nothing.
	writeFileSync(file, text);
	writeFileSync(keyPath(w.dir), "0".repeat(64));
	const third = await restart(w);
	assert.deepEqual(states(third), []);
	assert.equal(logged(w, "cars-store-refused").length, 2);
});

test("todo #189: a corrupt file loads as an empty book with a log line, and the server's book goes on and saves over it", async () => {
	for (const junk of ["{not json", "", "null", '{"v":1,"mac":"00","book":"{"}', '{"v":2}', "\u0000\u0001"]) {
		const w = world();
		mkdirSync(dirname(bookPath(w.dir)), { recursive: true });
		writeFileSync(bookPath(w.dir), junk);
		const book = await restart(w);
		assert.deepEqual(states(book), [], JSON.stringify(junk));
		assert.equal(logged(w, "cars-store-refused").length, 1, JSON.stringify(junk));
		w.forwarded();
		book.flush();
		assert.equal(carStore(w.dir).load().book !== undefined, true, "the next save is a good file");
	}
});

test("todo #189: the saved copy is private and whole: folder 700, file 600, no temp file left; a missing file is no refusal", async () => {
	const { w } = await riding();
	w.book.flush();
	const file = bookPath(w.dir);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(statSync(keyPath(w.dir)).mode & 0o777, 0o600);
	assert.equal(statSync(join(file, "..")).mode & 0o777, 0o700);
	assert.deepEqual(readdirSync(join(file, "..")).filter((n) => n.endsWith(".tmp")), []);
	const fresh = world();
	assert.equal(existsSync(bookPath(fresh.dir)), false);
	await restart(fresh);
	assert.deepEqual(logged(fresh, "cars-store-refused"), []);
});

test("todo #189: only live records are kept: an ended car a day after its end, a forward a day after it was made, and a train three days after its open with no car of its own left are pruned", async () => {
	const { w } = await riding();
	const shell = (await register(w, TRAIN, 222, "wA:p2"))?.secret;
	assert.equal((await set(w, shell, "returned", SHA_A, { reason: "unit red" }))?.ok, true);
	w.tick(12 * 3600_000);
	let again = await restart(w);
	assert.deepEqual(states(again), ["T-15:received,returned"], "an ended car is kept while its end is recent");
	assert.ok(again.forwardOf(SHA_B, INTEG));
	w.tick(13 * 3600_000);
	again = await restart(w);
	assert.deepEqual(states(again), [], "a day after its end it is gone");
	assert.equal(again.forwardOf(SHA_B, INTEG), undefined, "a forward is kept a day");
	assert.ok(again.trainOf("acme", CODE), "the train is kept for days");
	w.tick(3 * 24 * 3600_000);
	again = await restart(w);
	assert.equal(again.trainOf("acme", CODE), undefined);
	const saved = carStore(w.dir).load().book as SavedBook;
	assert.deepEqual([saved.cars.length, saved.forwards.length, saved.trains.length], [0, 0, 0]);
});

test("todo #189: the journal under the trainboard stays a display: a car and a notice record planted there do not enter a restored book, which takes back its own saved copy only", async () => {
	const { w } = await riding();
	const cars = join(w.stateDir, "trainboard", "acme", "cars"), name = `web-${SHA_A.slice(0, 12)}.json`;
	const file = JSON.parse(readFileSync(join(cars, name), "utf8"));
	writeFileSync(join(cars, `web-${SHA_B.slice(0, 12)}.json`), `${JSON.stringify({ ...file, car: { ...file.car, head: SHA_B, tickets: ["T-16"] } })}\n`);
	writeFileSync(join(cars, name.replace(".json", ".notice.json")), `${JSON.stringify({ v: 1, states: { received: { attempts: [], deliveredAt: "2026-11-07T08:00:00.000Z" } } })}\n`);
	const again = await restart(w);
	assert.deepEqual(states(again), ["T-15:received"]);
	assert.equal(again.read("acme")[0]!.notice, undefined, "the notice record on disk is not the book's");
	assert.deepEqual(again.pending().map((p) => p.entry.state), ["received"], "the received notice is still to be sent");
});
