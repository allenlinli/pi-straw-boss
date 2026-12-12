import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type LedgerRow, opener } from "../src/opener.ts";
import { CarBook } from "../src/server/carbook.ts";
import type { Slot } from "../src/server/record.ts";
import { joinTrainOpen, putLedger, readLedger, trainOpenOf } from "../src/server/towerstore.ts";
import { noteTrains } from "../src/server/trainnote.ts";
import { writeBoard } from "../src/train/board.ts";
import { takeBack } from "../src/train/takeback.ts";
import type { TrainDeployment } from "../src/train/targets.ts";
import { type CarCtx, type CarParams, type CarToolDeps, trainCar } from "../src/traincar.ts";
import { World } from "./fakes.ts";
import { carWorld, type CarWorld, COORD, INTEG, PUBLIC_URL, repo, startOf, TRAIN } from "./train-car-rig.ts";
import { CODE, SHA_A, SHA_B } from "./train-fixtures.ts";
import { cleanup, forwardEntry, slipBlock } from "./train-guard-rig.ts";

// An sb server restart in the middle of a train (live, 2026-12-03: Herdr shut down, the server exited, a train started it again). The new server holds no train's open, so the train's
// `train_car` is refused and tells it the way back: its integrator asks the tower to open the train again on the same manifest. That reopen used to be refused too ("a code is used once"),
// so nothing could move. The opener now takes the live train back on that reopen: the same integrator, the same base and cars as the open its ledger keeps, and that open's session still in a
// pane that carries the code's token. A different manifest, another integrator, or a session that no longer runs is refused as before.

let world = new World();
const cars: CarWorld[] = [];
afterEach(async () => {
	await world.stopAll();
	world = new World();
	cars.splice(0).forEach((w) => w.done());
	cleanup();
});

const manifest = (heads: string[] = [SHA_A], tail = "") => `train:\n  project: acme\n  app: web\n  code: ${CODE}\n  base: develop\n\n${heads.map((h, i) => `car: web | tickets: T-${15 + i} | branch: fix/t-${15 + i} | head: ${h}`).join("\n\n")}\n${tail}`;
const integratorDeps = (w: CarWorld): CarToolDeps => ({ role: () => "main", train: () => undefined, manifest: () => undefined, client: w.integ, home: w.root });
const integratorCtx = (...entries: unknown[]): CarCtx => ({ cwd: "/", sessionManager: { getBranch: () => entries } });
const received = { car: "T-15", state: "received", train: CODE, departs: "next train", project: "acme" } satisfies CarParams;
type Reply = { ok: boolean; error?: string; [k: string]: unknown } | undefined;

type Ledger = { entries(): LedgerRow[]; put(row: LedgerRow): void };
const inRows = (rows: LedgerRow[]): Ledger => ({ entries: () => [...rows], put: (row) => void rows.splice(0, rows.length, ...rows.filter((r) => r.key !== row.key), row) });
/** The sb server's opener of workspace wA, its ledger kept on disk across the restart (`rows`, or the towers' ledger files themselves), wrapped as the server wraps it to note each train in the car book it holds now. */
function server(w: CarWorld, rows: LedgerRow[], ledger: Ledger = inRows(rows)) {
	const open = opener({
		run: world.herdr.runFor("wA:p7"), sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2))), workspaceId: "wA", cwd: w.checkout, sessions: () => world.broker.sessionList() as never,
		send: async () => ({ status: "sent" }), tower: () => ({ id: "tower-wA", name: "tower · wA" }), stateDir: world.stateDir, maxTrains: () => 3, appsRefusal: () => undefined,
		ledger,
	});
	return noteTrains(open, { cars: w.book, checkout: async () => w.checkout, error: (what, message) => assert.fail(`${what}: ${message}`) });
}
/** The sb server starts again: a new book on the same store, and a new opener on the same ledger. */
async function restart(w: CarWorld, rows: LedgerRow[], ledger?: Ledger) {
	const book = new CarBook({ ...w.deps, secret: () => `secret-restart-${Math.random()}` } as never);
	w.cars.book = book;
	(w as { book: CarBook }).book = book;
	await book.restored;
	return server(w, rows, ledger);
}
const register = async (w: CarWorld, pane: string) => ((await w.call({ cmd: "cars-register", session: TRAIN, pid: 222, pane, started: startOf(222) })) as { secret?: string } | undefined)?.secret;
const returned = (w: CarWorld, secret: unknown): Promise<Reply> => w.call({ cmd: "cars-set", secret, state: "returned", car: { project: "acme", app: "web", head: SHA_A }, fields: { reason: "red after the restart" } });
const tabs = () => world.herdr.commands("tab", "create").length;

/** Train CODE opened by the server on the integrator's manifest, car T-15 received for it; the train runs in its own pane. `ledger`: the towers' opener ledger files the server keeps (towerstore.ts), which the car book reads and writes too. */
async function riding(o: { ledger?: boolean } = {}) {
	const w = carWorld({ store: true });
	cars.push(w);
	const { pushed } = repo(w);
	world.herdr.addTab("wA:t7", "tower", "wA:p7");
	await world.agent({ id: INTEG, name: "integ acme", pane: "wA:p1", tab: "wA:t1" }).start();
	world.autoMains({}, (pane) => (pane.env?.includes("STRAW_BOSS_ROLE=train") ? TRAIN : `opened-${pane.pane_id}`));
	const rows: LedgerRow[] = [], slot: Slot = { stateDir: w.stateDir, dir: w.dir, herdr: "/nowhere", primary: true, hash: "h", slot8: "h" };
	const ledger = o.ledger ? { entries: () => readLedger(slot, "wA", Date.now()), put: (row: LedgerRow) => putLedger(slot, "wA", row, Date.now()) } : undefined;
	if (ledger) Object.assign(w.deps, { openOf: (project: string, code: string) => trainOpenOf(slot, project, code, Date.now()), joinOpen: (project: string, code: string, head: string) => joinTrainOpen(slot, project, code, head, Date.now()) });
	const opened = await server(w, rows, ledger)({ request: manifest(), sender: INTEG, senderId: true, role: "train" });
	assert.equal(opened.main, TRAIN);
	// trainrestart-F002: the open's ledger row keeps the base, the heads and the remote the server read before the train existed; the caller sees none of it.
	assert.deepEqual((ledger?.entries() ?? rows).map((r) => r.opened?.kept), [{ base: "develop", heads: [SHA_A], url: PUBLIC_URL, appUrls: {}, apps: ["web"] }]);
	assert.equal((opened as { kept?: unknown }).kept, undefined);
	// The train's pi as Herdr and the broker list it (the car book's look).
	w.looks.set(TRAIN, { ...w.looks.get(TRAIN)!, pane: opened.pane });
	w.panes.set(opened.pane, { role: "train", train: { project: "acme", code: CODE } });
	w.forwarded();
	await trainCar(integratorDeps(w), received, integratorCtx(forwardEntry(COORD)));
	return { w, rows, opened, pushed, ledger };
}

test("after an sb server restart the integrator's reopen on the same manifest takes the live train back: no new tab, and its train_car works again, landed included", async () => {
	const { w, rows, opened, pushed } = await riding();
	const before = tabs();
	const open = await restart(w, rows);
	const secret = await register(w, opened.pane);
	const refused = await returned(w, secret);
	assert.equal(refused?.ok, false);
	assert.match(String(refused?.error), new RegExp(`this server did not open train ${CODE} of project acme for session ${TRAIN}\\. The sb server started at \\S+ and holds no train's open from before that: it takes this train back, with this session and no new tab, once its integrator asks the tower to open train ${CODE} again on the same manifest`));
	// The integrator's reopen is worded anew (its text is not the first open's): the base and the cars are the same.
	const again = await open({ request: manifest([SHA_A], "\nReopened after the sb server restart.\n"), sender: INTEG, senderId: true, role: "train" });
	assert.deepEqual(again, { tab: opened.tab, pane: opened.pane, main: TRAIN, sender: INTEG, train: { project: "acme", code: CODE }, repeated: true });
	assert.equal(tabs(), before, "no tab opens");
	const record = w.book.trainOf("acme", CODE)!;
	// trainrestart-F003: the record is the first open's, remotes included, from its ledger row: the train can land.
	assert.deepEqual([record.session, record.integrator, record.base, record.heads, record.url, record.appUrls, record.apps], [TRAIN, INTEG, "develop", [SHA_A], PUBLIC_URL, {}, ["web"]]);
	// The coordinator sends its slip again, the integrator receives the car from the tower's new forward, and the train sets its fate.
	w.forwarded();
	await trainCar(integratorDeps(w), received, integratorCtx(forwardEntry(COORD)));
	w.merged(pushed);
	const land = await w.call({ cmd: "cars-set", secret, state: "landed", car: { project: "acme", app: "web", head: SHA_A }, fields: { version: "4.2.0", commit: pushed } });
	assert.deepEqual([land?.ok, land?.error], [true, undefined]);
	assert.deepEqual(w.book.pending().filter((p) => p.entry.state === "landed").map((p) => p.file.car.tickets[0]), ["T-15"], "its coordinator is told");
	// A second reopen is answered the same way, from the ledger.
	assert.equal((await open({ request: manifest([SHA_A], "\nReopened after the sb server restart.\n"), sender: INTEG, senderId: true, role: "train" })).repeated, true);
	assert.equal(tabs(), before);
});

test("a car that joined the train before its first assemble stays the train's: its open's ledger row keeps it, and the reopen after a restart takes the train back with it", async () => {
	const { w, rows, opened, pushed, ledger } = await riding({ ledger: true });
	// T-16 comes after the open; the integrator receives it for the train, which has not assembled.
	const joined = slipBlock({ tickets: "T-16", branch: "fix/t-16", head: SHA_B });
	w.book.noteForward({ fwd: "f".repeat(16), from: COORD, to: [INTEG], text: joined });
	await trainCar(integratorDeps(w), { ...received, car: "T-16" }, integratorCtx(forwardEntry(COORD, joined)));
	assert.deepEqual(w.book.trainOf("acme", CODE)?.heads, [SHA_A, SHA_B]);
	assert.deepEqual(ledger!.entries().map((r) => [r.opened?.kept?.heads, r.opened?.kept?.joined]), [[[SHA_A], [SHA_B]]], "the manifest's heads stay as the open read them; the joined car beside them");
	// The train's pi restarting changes nothing the server holds; the server restarting does, until the integrator's reopen on the same manifest takes the train back.
	const open = await restart(w, rows, ledger);
	assert.equal((await open({ request: manifest([SHA_A], "\nReopened after the sb server restart.\n"), sender: INTEG, senderId: true, role: "train" })).repeated, true);
	assert.deepEqual(w.book.trainOf("acme", CODE)?.heads, [SHA_A, SHA_B]);
	// The integrator may send the reopen with the joined car in it as well: the same train.
	assert.equal((await open({ request: manifest([SHA_A, SHA_B], "\nWith T-16.\n"), sender: INTEG, senderId: true, role: "train" })).repeated, true);
	// The coordinator sends T-16's slip again, the integrator receives it again from the new forward, and the train lands it.
	w.book.noteForward({ fwd: "f".repeat(16), from: COORD, to: [INTEG], text: joined });
	await trainCar(integratorDeps(w), { ...received, car: "T-16" }, integratorCtx(forwardEntry(COORD, joined)));
	w.merged(pushed, SHA_B);
	const land = await w.call({ cmd: "cars-set", secret: await register(w, opened.pane), state: "landed", car: { project: "acme", app: "web", head: SHA_B }, fields: { version: "4.2.0", commit: pushed } });
	assert.deepEqual([land?.ok, land?.error], [true, undefined]);
});

test("departure uses the receipt, keeps auto and all active slip targets through a late join, return and server restart", async () => {
	const w = carWorld({ store: true });
	cars.push(w);
	repo(w);
	world.herdr.addTab("wA:t7", "tower", "wA:p7");
	world.herdr.workspace("wA").worktree = { checkout_path: w.checkout };
	await world.agent({ id: INTEG, name: "integ acme", pane: "wA:p1", tab: "wA:t1" }).start();
	world.autoMains({}, () => TRAIN);
	const slot: Slot = { stateDir: w.stateDir, dir: w.dir, herdr: "/nowhere", primary: true, hash: "h", slot8: "h" };
	const ledger = { entries: () => readLedger(slot, "wA", Date.now()), put: (row: LedgerRow) => putLedger(slot, "wA", row, Date.now()) };
	Object.assign(w.deps, { openOf: (p: string, c: string) => trainOpenOf(slot, p, c, Date.now()), joinOpen: (p: string, c: string, h: string, plan?: TrainDeployment) => joinTrainOpen(slot, p, c, h, Date.now(), plan) });
	const config = (target: string) => writeFileSync(join(w.checkout, ".straw-boss", "apps.json"), JSON.stringify({ apps: [{ name: "web", dir: ".", integration: { base: "develop", stages: ["merge", "deploy"], targets: { [target]: "auto", ws04: "strict" } } }] }));
	config("ws01");
	const receive = async (text: string, car: string) => {
		w.book.noteForward({ fwd: "f".repeat(16), from: COORD, to: [INTEG], text });
		return trainCar(integratorDeps(w), { ...received, car }, integratorCtx(forwardEntry(COORD, text)));
	};
	const auth = '"merge and deploy ws04 and blue"', first = slipBlock({ deploy: "ws04", auth });
	await receive(first, "T-15");
	const open = server(w, [], ledger), send = (targets: string, slip: string) => open({ request: `${manifest([])}  targets: ${targets}\n\n${slip}`, sender: INTEG, senderId: true, role: "train" });
	await assert.rejects(send("ws01", slipBlock({ deploy: "none", auth })), /receipt.*ws04/);
	assert.equal(tabs(), 0);
	const opened = await send("[ws01,ws04]", first);
	const targets = () => w.book.deploymentFor("acme", CODE, "web");
	assert.deepEqual(targets(), { targets: ["ws01", "ws04"] });
	const second = { tickets: "T-16", branch: "fix/t-16", head: SHA_B, deploy: "blue" };
	await assert.rejects(receive(slipBlock(second), "T-16"), /auth.*ws04/);
	const joined = await receive(slipBlock({ ...second, auth }), "T-16");
	assert.match(joined.text, /blue/);
	assert.deepEqual(targets(), { targets: ["blue", "ws01", "ws04"] });
	w.looks.set(TRAIN, { ...w.looks.get(TRAIN)!, pane: opened.pane });
	w.panes.set(opened.pane, { role: "train", train: { project: "acme", code: CODE } });
	assert.equal((await returned(w, await register(w, opened.pane)))?.ok, true);
	assert.deepEqual(targets(), { targets: ["blue", "ws01"] });
	config("changed");
	const reopen = await restart(w, [], ledger);
	assert.deepEqual(targets(), { targets: ["blue", "ws01"] }, "ended train: use the opener ledger without a live record");
	await assert.rejects(receive(slipBlock({ ...second, deploy: "none", auth }), "T-16"), /deploy differs from the receipt/, "a resend before take-back cannot drop the joined target");
	await reopen({ request: manifest(), sender: INTEG, senderId: true, role: "train" });
	assert.deepEqual(targets(), { targets: ["blue", "ws01"] }, "take-back cannot rewrite the original targets");
});

test("a reopen on another manifest, or from another integrator, is refused and takes nothing back", async () => {
	const { w, rows } = await riding();
	const before = tabs();
	const open = await restart(w, rows);
	await assert.rejects(open({ request: manifest([SHA_A, SHA_B]), sender: INTEG, senderId: true, role: "train" }), /The train 1106m of project acme is already open; a code is used once\. It is not taken back: this manifest names base develop and 2 cars, not the base develop and the 1 car it opened on/);
	await assert.rejects(open({ request: manifest().replace("base: develop", "base: main"), sender: INTEG, senderId: true, role: "train" }), /It is not taken back: this manifest names base main/);
	await world.agent({ id: "sess-integ-2", name: "integ two", pane: "wA:p3", tab: "wA:t1" }).start();
	await assert.rejects(open({ request: manifest(), sender: "sess-integ-2", senderId: true, role: "train" }), /It is not taken back: it was opened for integrator sess-integ-1, not sess-integ-2/);
	assert.equal(w.book.trainOf("acme", CODE), undefined, "the server holds no train");
	assert.equal(tabs(), before);
});

test("a reopen while the train's session no longer runs in its pane is refused: the pane token alone is no train", async () => {
	const { w, rows, opened } = await riding();
	const before = tabs();
	const open = await restart(w, rows);
	// The train's pi ended; its pane keeps the code's token (or a process of the same user wrote one).
	await world.agents.find((a) => a.id === TRAIN)!.stop();
	const pane = world.herdr.panes.find((p) => p.pane_id === opened.pane)!;
	pane.tokens.sb_train = `acme/${CODE}`;
	// Worded anew: the same text word for word is answered from the ledger as the first open was, and a session that does not run holds nothing in the car book.
	await assert.rejects(open({ request: manifest([SHA_A], "\nReopened after the sb server restart.\n"), sender: INTEG, senderId: true, role: "train" }), new RegExp(`It is not taken back: its session ${TRAIN} does not run in a pane that carries its train token`));
	assert.equal(w.book.trainOf("acme", CODE), undefined);
	assert.equal(tabs(), before);
});

test("trainrestart-F004: a train's open stays in the opener ledger past 24 h while its trainboard is kept, so a train left overnight is still taken back; without it the refusal names the way out", () => {
	const w = carWorld();
	cars.push(w);
	const slot: Slot = { stateDir: w.stateDir, dir: w.dir, herdr: "/nowhere", primary: true, hash: "h", slot8: "h" }, now = Date.parse("2026-11-08T12:00:00Z"), old = now - 30 * 3600_000;
	const row = (key: string, code: string): LedgerRow => ({ key, sender: INTEG, outcome: "opened", at: old, opened: { tab: "t", pane: "wA:p2", main: TRAIN, sender: INTEG, train: { project: "acme", code }, kept: { base: "develop", heads: [SHA_A], url: PUBLIC_URL } } });
	writeBoard(w.stateDir, { v: 1, project: "acme", app: "web", code: CODE, writer: { session: TRAIN, pid: 4242, started: "2026-11-07T06:00:00.000Z" }, updated: "2026-11-07T07:00:00.000Z", round: 1, cars: [], steps: [] });
	putLedger(slot, "wA", row("k1", CODE), old);
	putLedger(slot, "wA", row("k2", "2026-11-06-x"), old);
	putLedger(slot, "wA", { key: "k3", sender: "s", outcome: "opened", at: old, opened: { tab: "t", pane: "p", main: "m", sender: "s" } }, old);
	assert.deepEqual(readLedger(slot, "wA", now).map((r) => r.key), ["k1"], "the train whose trainboard is kept; not one with none, nor a main's");
	assert.equal(trainOpenOf(slot, "acme", CODE, now)?.main, TRAIN);
	const back = takeBack([], { project: "acme", code: CODE }, manifest(), INTEG, [{ tab: "t", pane: "wA:p2", session: TRAIN }]);
	assert.ok("why" in back);
	assert.match(back.why, /keeps no open of train 2026-11-06-m \(a row lives 24 h, and while the train's trainboard is kept\)[^]*close its pane, then end it with cli\.mjs train end, or revive it with boss_revive_main/);
});
