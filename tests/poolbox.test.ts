import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { writeHold } from "../src/hold.ts";
import { LinkStore } from "../src/link/store.ts";
import { receivedRefusal } from "../src/pool/target.ts";
import { alice as receiver, bob as sender, rosterOf, TEAM_HEX, writeDevice, writeTeam } from "./link/holder-world.ts";
import type { PoolIn, PoolSink } from "../src/link/holdertypes.ts";
import { decodePlaintext, encodePlaintext } from "../src/link/kinds.ts";
import type { PoolWire } from "../src/link/pool.ts";
import { opener } from "../src/opener.ts";
import { createPoolLink } from "../src/pool/away.ts";
import { poolOpenPlan } from "../src/pool/open.ts";
import { placeItem, targetRefusal } from "../src/pool/place.ts";
import { claimItem, finishItem, poolKey, postItem, readItem } from "../src/pool/store.ts";
import { createPoolBox, type PoolWorkerOpen } from "../src/server/poolbox.ts";
import { until, World } from "./fakes.ts";

// Phase C of the work pool, C3 (docs/specs/2026-12-02-todo-pool.md §8, Phase C; the boss's decisions 1 and 2): the box's side. A confirmed item with `worker` fields is claimed for a reserved session id and
// its worker main opened by code, with no ally run (no model hop); the target checks the sender and hold again before the claim. When the item is done the box sends `done` home once, and the home marks it done and
// tells its poster once. The box's board carries the states of the items it received, and no ticket id.

const NOW = 1_764_633_600_000, MIN = 60_000, ALICE = sender.id, DAVE = receiver.id, TEAM = TEAM_HEX, ASK = "0123456789abcdef0123456789abcdef";
let root = "", world = new World();
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), "psb-poolbox-"))));
afterEach(async () => {
	rmSync(root, { recursive: true, force: true });
	await world.stopAll();
	world = new World();
});
const target = { team: TEAM, device: DAVE, label: "ci-box", short: "dddddd", attended: false, poolOk: true };

/** alice (the home) and dave (a box), their sinks wired to each other; dave's confirm goes to its pool box, which opens through `open`. */
function boxWorld(open: (o: PoolWorkerOpen) => Promise<{ main: string }>, worker = true) {
	const dirs = (who: string) => { const bound = join(root, `${who}-projects`); mkdirSync(join(bound, "app"), { recursive: true }); mkdirSync(join(root, who), { recursive: true }); return { bound, state: join(root, who) }; };
	const a = dirs("alice"), d = dirs("dave");
	let now = NOW;
	const told: { to: string; text: string }[] = [], sent: PoolWire[] = [], sinks: Record<string, PoolSink> = {}, opens: PoolWorkerOpen[] = [];
	const meta: Record<string, Omit<PoolIn, "team" | "message">> = { [ALICE]: { from: ALICE, fromLabel: "alice-mac", fromAttended: true, level: "dispatch" }, [DAVE]: { from: DAVE, fromLabel: "ci-box", fromAttended: false, level: "none" } };
	/** The wire's faults: `drop` loses a message on its way, and `boxDown` makes the box's own sends fail. */
	const net: { drop?: (m: PoolWire, from: string) => boolean; boxDown?: boolean; level?: string; missing?: boolean; unattended?: boolean; held?: boolean } = {};
	const deliver = (from: string, to: string, message: PoolWire): void => { if (from === DAVE) { sent.push(message); if (to === ALICE && net.missing) throw new Error("That device is not a teammate"); } if (net.drop?.(message, from)) return; for (const r of sinks[to]!.take({ team: TEAM, ...meta[from]!, message })) deliver(to, from, r); };
	const store = new LinkStore(join(d.state, "link"));
	writeDevice(store, receiver, "ci-box");
	const apply = () => {
		writeTeam(store, rosterOf(net.missing ? [] : ["bob"], net.unattended ? ["bob"] : []), receiver);
		writeFileSync(join(d.state, "config.json"), JSON.stringify({ link: { trust: { [ALICE]: net.level ?? "dispatch" } } }));
		if (net.held) writeHold(join(d.state, "capacity"), { v: 1, at: now, held: { team: TEAM, device: DAVE, label: "other", short: "other", by: ASK, byName: "main", since: now } });
	};
	apply();
	const checkReceived: typeof receivedRefusal = (dir, from, at) => receivedRefusal(dir, from, at, join(root, "absent-policy"));
	const events: string[] = [];
	const box = createPoolBox({ stateDir: d.state, now: () => now, log: event => void events.push(event), checkReceived, send: async (_team, device, m) => { if (net.boxDown) throw new Error("the relay is unreachable"); deliver(DAVE, device, m); }, open: async (o) => (opens.push(o), open(o)) });
	sinks[ALICE] = createPoolLink({ stateDir: a.state, now: () => now, log: () => {}, project: () => a.bound, tell: (to, text) => void told.push({ to, text }) });
	sinks[DAVE] = createPoolLink({ stateDir: d.state, now: () => now, log: () => {}, project: () => d.bound, refuse: (m) => targetRefusal(m, undefined), confirmed: (it) => void box.confirmed(it) });
	const posted = postItem(a.state, { project: join(a.bound, "app"), task: { subject: "Port the parser", description: "Move the parser to the new grammar.", anchor: "npm test -- parser", points: 2, metadata: { ticket: "MP-123" } }, by: "session:poster-1", name: "api work", now, device: { to: DAVE, ...(worker ? { worker: { branch: "feat/parser", base: "main" } } : {}) } });
	const place = { stateDir: a.state, now: () => now, self: () => ALICE, attended: () => true, targets: () => [target], teamProject: () => a.bound, send: async (_t: string, device: string, m: PoolWire) => deliver(ALICE, device, m), log: () => {} };
	return { a, d, box, events, checkReceived, apply, posted, told, sent, opens, place, net, key: poolKey(join(a.bound, "app")).key, boxKey: poolKey(join(d.bound, "app")).key, clock: (t: number) => void (now = t), deliver };
}

test("a confirmed item with worker fields opens a worker main by code, claimed first for its reserved session id; a failed open sends it home with the reason", async () => {
	const w = boxWorld(async (o) => ({ main: o.claim.id }));
	await placeItem(w.place, w.key, w.posted.id, target, ASK);
	await until(() => w.opens.length === 1, "the box's open");
	const o = w.opens[0]!;
	assert.deepEqual([o.spec.branch, o.spec.base, o.spec.points, o.ask, o.device, o.team], ["feat/parser", "main", 2, ASK, ALICE, TEAM], "the slip is the item's, and the ask the push carried");
	assert.match(o.claim.id, /^[0-9a-f-]{36}$/);
	assert.match(o.brief, /Port the parser[\s\S]*Move the parser to the new grammar[\s\S]*npm test -- parser/);
	const there = readItem(w.d.state, w.boxKey, w.posted.id)!;
	assert.deepEqual([there.state, there.claim?.by, there.claim?.opening !== undefined], ["claimed", o.claim.id, true], "claimed for the reserved id before the open");
	assert.equal(readItem(w.a.state, w.key, w.posted.id)?.state, "sent");
	await w.box.tick();
	assert.equal(w.opens.length, 1, "a claimed item is not opened again");

	const bad = boxWorld(async () => { throw new Error("this box opens no workers: config.json has no workers section"); });
	await placeItem(bad.place, bad.key, bad.posted.id, target);
	await until(() => readItem(bad.a.state, bad.key, bad.posted.id)?.state === "open", "the item home again");
	assert.match(readItem(bad.a.state, bad.key, bad.posted.id)!.history.at(-1)!.why!, /refused by ci-box: .*no workers section/);
	assert.equal(readItem(bad.d.state, bad.boxKey, bad.posted.id)?.state, "dropped", "the box keeps no copy to offer");
});

test("a lost confirm strands nothing: the box acks its unconfirmed copy again, and the home confirms it, or cancels a push it took back", async () => {
	const w = boxWorld(async (o) => ({ main: o.claim.id }));
	let lost = 0;
	w.net.drop = (m) => m.op === "confirm" && lost++ === 0;
	await placeItem(w.place, w.key, w.posted.id, target, ASK);
	assert.equal(readItem(w.a.state, w.key, w.posted.id)?.state, "sent");
	assert.equal(readItem(w.d.state, w.boxKey, w.posted.id)?.from?.confirmed, undefined, "the confirm was lost");
	const acks = () => w.sent.filter((m) => m.op === "ack").length, first = acks();
	await w.box.tick();
	assert.equal(acks(), first, "not in the push's first minute");
	w.clock(NOW + 2 * MIN);
	await w.box.tick();
	await until(() => w.opens.length === 1, "the box's open after the confirm came again");
	assert.equal(acks(), first + 1);

	const back = boxWorld(async (o) => ({ main: o.claim.id }));
	back.net.drop = (m) => m.op === "confirm";
	await placeItem(back.place, back.key, back.posted.id, target);
	const { updateItem } = await import("../src/pool/store.ts");
	const { reverted } = await import("../src/link/pool.ts");
	updateItem(back.a.state, back.key, back.posted.id, undefined, (it) => reverted(it, NOW + MIN, "taken back"));
	back.net.drop = undefined;
	back.clock(NOW + 2 * MIN);
	await back.box.tick();
	assert.equal(readItem(back.d.state, back.boxKey, back.posted.id)?.state, "dropped", "the home cancelled a push it took back");
	assert.equal(back.opens.length, 0);
});

for (const worker of [true, false]) for (const [change, reason] of [[{ level: "forward" }, /forward/], [{ missing: true }, /roster/], [{ unattended: true }, /attended/], [{ held: true }, /held by another/]] as const) test(`${worker ? "open" : "claim"} refuses ${Object.keys(change)[0]} after receipt`, async () => {
	const w = boxWorld(async o => ({ main: o.claim.id }), worker);
	w.net.drop = m => m.op === "confirm";
	await placeItem(w.place, w.key, w.posted.id, target, ASK);
	Object.assign(w.net, change);
	w.apply();
	w.net.drop = undefined;
	const it = readItem(w.d.state, w.boxKey, w.posted.id)!;
	w.deliver(ALICE, DAVE, { op: "confirm", pushId: it.from!.pushId, item: it.id });
	if (!worker) {
		const got = claimItem(w.d.state, w.boxKey, it.id, { by: "box-main", now: NOW, checkReceived: w.checkReceived });
		assert.ok("refusal" in got);
		assert.match(got.refusal, reason);
		await w.box.tick();
	}
	assert.equal(w.opens.length, 0);
	assert.equal(readItem(w.d.state, w.boxKey, it.id)?.state, "dropped");
	if (w.net.missing) {
		await w.box.tick();
		assert.equal(w.events.filter(e => e === "pool-report-dropped").length, 1);
		assert.ok(readItem(w.d.state, w.boxKey, it.id)?.from?.reported);
		assert.equal(w.sent.filter(m => m.op === "refuse").length, 0);
	} else assert.match(readItem(w.a.state, w.key, it.id)!.history.at(-1)!.why!, reason);
});

test("an idle main gets no offer when the received item's sender has lost dispatch", async () => {
	const w = boxWorld(async o => ({ main: o.claim.id }), false);
	await placeItem(w.place, w.key, w.posted.id, target, ASK);
	assert.ok(readItem(w.d.state, w.boxKey, w.posted.id)?.from?.confirmed);
	w.net.level = "forward";
	w.apply();
	const { createPoolWatch } = await import("../src/server/poolwatch.ts");
	const told: string[] = [], session = "idle-main";
	const watch = createPoolWatch({ stateDir: w.d.state, now: () => NOW + MIN, checkReceived: w.checkReceived, log: () => {}, tell: async (_to, text) => (told.push(text), true), tellTower: async () => true, tellHead: async () => true, cwdOf: () => join(w.d.bound, "app"), live: () => new Set([session]) });
	await watch.tick([{ session, name: session, workspace: "w1", role: "main", state: "idle", workers: [], paneStatus: "idle", duty: "coordinator", worked: NOW - 20 * MIN }], [{ v: 1, session, updated: NOW, doing: [], ready: [], open: 0 }]);
	assert.deepEqual(told, []);
	assert.equal(readItem(w.d.state, w.boxKey, w.posted.id)?.state, "dropped");
});

test("the box reads its trust of the sender again before it opens a worker: below dispatch now, the item goes home and nothing opens", async () => {
	const w = boxWorld(async (o) => ({ main: o.claim.id }));
	w.net.drop = (m) => m.op === "confirm";
	await placeItem(w.place, w.key, w.posted.id, target, ASK);
	w.net.drop = undefined;
	w.net.level = "forward";
	w.apply();
	w.clock(NOW + 2 * MIN);
	await w.box.tick();
	await until(() => readItem(w.a.state, w.key, w.posted.id)?.state === "open", "the item home again");
	assert.equal(w.opens.length, 0, "nothing opened");
	assert.match(readItem(w.a.state, w.key, w.posted.id)!.history.at(-1)!.why!, /refused by ci-box: this computer trusts alice-mac at forward; a pool item needs dispatch/);
	assert.equal(readItem(w.d.state, w.boxKey, w.posted.id)?.state, "dropped");
});

test("an item sent home while the box cannot reach its home is sent again at the next minute", async () => {
	const w = boxWorld(async () => { throw new Error("this box opens no workers: config.json has no workers section"); });
	w.net.boxDown = true;
	await placeItem(w.place, w.key, w.posted.id, target);
	await until(() => readItem(w.d.state, w.boxKey, w.posted.id)?.state === "dropped", "the box's copy dropped");
	assert.equal(readItem(w.a.state, w.key, w.posted.id)?.state, "sent", "the refusal did not go");
	assert.equal(readItem(w.d.state, w.boxKey, w.posted.id)?.from?.reported, undefined, "not reported while it did not go");
	w.net.boxDown = false;
	await w.box.tick();
	assert.equal(readItem(w.a.state, w.key, w.posted.id)?.state, "open", "home again");
	assert.match(readItem(w.a.state, w.key, w.posted.id)!.history.at(-1)!.why!, /refused by ci-box: .*no workers section/);
	assert.notEqual(readItem(w.d.state, w.boxKey, w.posted.id)?.from?.reported, undefined);
});

test("an item with no worker fields is not opened: the box's idle mains are offered it", async () => {
	const w = boxWorld(async (o) => ({ main: o.claim.id }));
	const { updateItem } = await import("../src/pool/store.ts");
	updateItem(w.a.state, w.key, w.posted.id, undefined, (it) => ({ ...it, device: { to: DAVE } }));
	await placeItem(w.place, w.key, w.posted.id, target);
	await w.box.tick();
	assert.equal(w.opens.length, 0);
	assert.equal(readItem(w.d.state, w.boxKey, w.posted.id)?.state, "open");
});

test("done reaches the home and its poster exactly once", async () => {
	const w = boxWorld(async (o) => ({ main: o.claim.id }));
	await placeItem(w.place, w.key, w.posted.id, target, ASK);
	await until(() => w.opens.length === 1, "the box's open");
	const n = readItem(w.d.state, w.boxKey, w.posted.id)!.claim!.n;
	w.clock(NOW + 30 * MIN);
	finishItem(w.d.state, w.boxKey, w.posted.id, { n, now: NOW + 30 * MIN, sha: "c986d17a", evidence: [{ command: "npm test -- parser", sha: "c986d17a", result: "pass", at: "2026-12-02T10:00:00Z" }] });
	await w.box.tick();
	await w.box.tick();
	assert.equal(w.sent.filter((m) => m.op === "done").length, 1, "the box sends done once");
	const home = readItem(w.a.state, w.key, w.posted.id)!;
	assert.deepEqual([home.state, home.last?.outcome, home.last?.sha, home.task.evidence?.[0]?.command], ["done", "done", "c986d17a", "npm test -- parser"]);
	assert.equal(w.told.length, 1);
	assert.equal(w.told[0]!.to, "poster-1");
	assert.match(w.told[0]!.text, /^pool_done: .*p_[a-z2-7]{10}.*Port the parser.*ci-box.*c986d17a/);
	w.deliver(DAVE, ALICE, w.sent.find((m) => m.op === "done")!);
	assert.equal(w.told.length, 1, "a done sent again tells nobody again");
});

test("the box's board message carries the states of the items it received, with the holder's name and sha, and no ticket id or task text", async () => {
	const w = boxWorld(async (o) => ({ main: o.claim.id }));
	await placeItem(w.place, w.key, w.posted.id, target, ASK);
	await until(() => w.opens.length === 1, "the box's open");
	const sink = createPoolLink({ stateDir: w.d.state, now: () => NOW, log: () => {}, project: () => w.d.bound });
	const rows = sink.board!(TEAM, (session) => (session === w.opens[0]!.claim.id ? "worker · feat/parser" : undefined));
	assert.deepEqual(rows, [{ item: w.posted.id, state: "claimed", holder: "worker · feat/parser" }]);
	assert.deepEqual(sink.board!("ff".repeat(16), () => undefined), [], "another team's board names none of them");
	const plain = encodePlaintext("board", { entries: [], pool: rows });
	assert.deepEqual(decodePlaintext("board", plain)?.pool, rows);
	assert.equal(decodePlaintext("board", plain)?.holds, undefined);
	assert.ok(!plain.toString("utf8").includes("MP-123") && !plain.toString("utf8").includes("Port the parser"), "no ticket id and no task text cross to the whole team");
});

test("a held box offers its idle mains only its holder's items, and never an item with a worker", async () => {
	const { writeHold } = await import("../src/hold.ts");
	const { createPoolWatch } = await import("../src/server/poolwatch.ts");
	const { putItem } = await import("../src/pool/store.ts");
	const { receivedItem } = await import("../src/link/pool.ts");
	const state = join(root, "box"), project = join(root, "box-projects", "app");
	mkdirSync(project, { recursive: true });
	const got = (id: string, device: string, worker?: { branch: string }) => putItem(state, poolKey(project).project, id, () => ({ ...receivedItem({ repo: "app", task: { subject: `from ${device.slice(0, 1)}` }, posted: { at: NOW }, ...(worker ? { worker } : {}) }, { item: id, pushId: "0".repeat(32), team: TEAM, device, label: device.slice(0, 4), project: poolKey(project).project, now: NOW }), from: { team: TEAM, device, label: device.slice(0, 4), pushId: "0".repeat(32), at: NOW, confirmed: NOW, ...(worker ? { worker } : {}) } }))!;
	const own = postItem(state, { project, task: { subject: "the box's own" }, by: "boss", now: NOW }), holders = got("p_hhhhhhhhhh", ALICE), other = got("p_oooooooooo", "o".repeat(26)), worker = got("p_wwwwwwwwww", ALICE, { branch: "feat/x" });
	writeHold(join(state, "capacity"), { v: 1, at: NOW, held: { team: TEAM, device: ALICE, label: "alice-mac", short: "aaaaaa", by: "0123456789abcdef", byName: "work-on", since: NOW - 12 * MIN } });
	const told: string[] = [], mains = ["m1", "m2", "m3", "m4"];
	const watch = createPoolWatch({ stateDir: state, checkReceived: (_dir, f) => targetRefusal({ from: f.device, fromLabel: f.label, fromAttended: true, level: "dispatch" }, ALICE), now: () => NOW + MIN, log: () => {}, tell: async (_to, text) => (told.push(text), true), tellTower: async () => true, tellHead: async () => true, cwdOf: () => project, live: () => new Set(mains) });
	await watch.tick(mains.map((session) => ({ session, name: session, workspace: "w1", role: "main", state: "idle", workers: [], paneStatus: "idle", duty: "coordinator", worked: NOW - 20 * MIN })), mains.map((session) => ({ v: 1, session, updated: NOW, doing: [], ready: [], open: 0 })));
	assert.deepEqual([own, holders, other, worker].map((it) => told.some((t) => t.includes(it.id))), [false, true, false, false]);
});

// ---- the opener: a worker for a pool item starts under its reserved session id ---------------------------------------------------------------------------------

test("the opener starts a pool item's worker under the reserved session id the claim names, and its handoff names the claim's import", async () => {
	const folder = join(root, "app");
	mkdirSync(folder, { recursive: true });
	const it = postItem(world.stateDir, { project: folder, task: { subject: "Port the parser" }, by: "link:dave", now: Date.now() });
	const plan = poolOpenPlan(world.stateDir, it.id, Date.now());
	assert.ok(!("refusal" in plan));
	const handed: { to: string; message: string }[] = [];
	world.herdr.addTab("wA:t7", "tower", "wA:p7");
	world.herdr.onAgentStart = (pane, args) => void world.agent({ id: args[args.indexOf("--session-id") + 1]!, name: "worker · feat/parser", pane: pane.pane_id, env: { STRAW_BOSS_ROLE: "main" } }).start();
	const o = opener({ run: world.herdr.runFor("wA:p7"), sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2))), workspaceId: "wA", cwd: "/w/alpha", sessions: () => world.broker.sessionList() as never, send: async (to, message) => (handed.push({ to, message }), { status: "sent" }), tower: () => ({ id: "tower-wA", name: "tower · wA" }), stateDir: world.stateDir, workerPanes: () => new Set() });
	const opened = await o({ request: "Port the parser.", sender: "link:dev123", peer: { id: "link:dev123", label: "mac", short: "dev123" }, role: "worker", worker: { dir: folder, branch: "feat/parser", base: "origin/main", points: 2, label: "feat/parser" }, poolClaim: plan });
	assert.equal(opened.main, plan.id);
	const start = world.herdr.commands("agent", "start")[0]!;
	assert.equal(start[start.indexOf("--session-id") + 1], plan.id);
	const h = handed.find((x) => x.to === plan.id)!.message;
	assert.ok(h.includes(JSON.stringify({ action: "import", path: plan.file, append: true })), h);
});
