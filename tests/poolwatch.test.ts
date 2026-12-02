import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { repos } from "./topic-fixture.ts";
import type { MainCap, MainFacts } from "../src/capacity.ts";
import { closeoutPath } from "../src/closeout.ts";
import { recordPath } from "../src/roles.ts";
import { claimItem, finishItem, poolKey, postItem, readItem, updateItem } from "../src/pool/store.ts";
import { staleText } from "../src/pool/rule.ts";
import { createPoolWatch, type PoolWatchDeps } from "../src/server/poolwatch.ts";

// The server's look at the pools (docs/specs/2026-12-02-todo-pool.md §4): one offer to one idle main, not again within 30 minutes; none to a working pane; a 15-minute wait raises one `pool_waits` to the project's
// tower; the lease: a dead holder's claim returns at 30 minutes with the progress its journal recorded, a journal that shows it completed marks it done, a closed-out holder's claim waits for `taken` or 24 h, a claim
// not imported is reminded at 10 minutes and returned at 30, and a script whose pid ended is returned. The clock is the test's own.

const MIN = 60_000;
function world() {
	const r = repos(), dir = mkdtempSync(join(tmpdir(), "sb-poolwatch-")), key = poolKey(r.sb).key;
	let now = 1_764_633_600_000;
	const told: { to: string; text: string }[] = [], towers: { workspace?: string; text: string }[] = [];
	const facts: MainFacts[] = [], caps: MainCap[] = [];
	const deps: PoolWatchDeps = {
		stateDir: dir, now: () => now, log: () => {}, tell: async (to, text) => (told.push({ to, text }), true), tellTower: async (workspace, text) => (towers.push({ workspace, text }), true),
		cwdOf: () => r.sb, live: () => new Set(facts.map((f) => f.session)),
	};
	const main = (session: string, o: Partial<MainFacts> = {}) => { facts.push({ session, name: `main ${session}`, workspace: "w1", role: "main", state: "idle", workers: [], paneStatus: "idle", duty: "coordinator", worked: now - 20 * MIN, ...o }); caps.push({ v: 1, session, updated: now, doing: [], ready: [], open: 0 }); };
	return { r, dir, key, deps, told, towers, facts, caps, main, at: () => now, step: (ms: number) => void (now += ms) };
}
/** A session file with one `todo/v1` entry holding the claimed task, and the role record that names it. */
function journal(w: ReturnType<typeof world>, session: string, task: Record<string, unknown>) {
	const file = join(w.dir, "sessions", `2026-12-02T00-00-00-000Z_${session}.jsonl`);
	mkdirSync(join(w.dir, "sessions"), { recursive: true });
	writeFileSync(file, `${JSON.stringify({ type: "custom", customType: "todo/v1", data: { v: 1, nextId: 2, tasks: [task] } })}\n`);
	mkdirSync(join(w.dir, "roles"), { recursive: true });
	writeFileSync(recordPath(w.dir, file), JSON.stringify({ role: "main", pane: "w1:p9", tab: "w1:t9", workspace: "w1", file, at: 1 }));
	return file;
}

test("one offer to one idle main, not again within 30 minutes; none to a working pane", async () => {
	const w = world(), watch = createPoolWatch(w.deps);
	w.main("idle-1");
	w.main("busy-1", { paneStatus: "working", worked: w.at() - 90 * MIN });
	const it = postItem(w.dir, { project: w.r.sb, task: { subject: "Port the parser", points: 2 }, by: "boss", now: w.at() });
	await watch.tick(w.facts, w.caps);
	assert.deepEqual(w.told.map((t) => t.to), ["idle-1"]);
	assert.ok(w.told[0]!.text.includes(it.id) && w.told[0]!.text.includes('pool {"action":"claim"'));
	w.step(10 * MIN);
	await watch.tick(w.facts, w.caps);
	assert.equal(w.told.length, 1, "not again within 30 minutes");
	w.step(21 * MIN);
	await watch.tick(w.facts, w.caps);
	assert.equal(w.told.length, 2, "again after 30");
});

test("a 15-minute wait with no idle main raises one pool_waits to the project's tower", async () => {
	const w = world(), watch = createPoolWatch(w.deps);
	w.main("busy-1", { paneStatus: "working" });
	const it = postItem(w.dir, { project: w.r.sb, task: { subject: "w" }, by: "boss", now: w.at() });
	await watch.tick(w.facts, w.caps);
	assert.equal(w.towers.length, 0);
	w.step(16 * MIN);
	await watch.tick(w.facts, w.caps);
	assert.equal(w.towers.length, 1);
	assert.equal(w.towers[0]!.workspace, "w1");
	assert.ok(w.towers[0]!.text.startsWith(`pool_waits: ${it.id}`));
	w.step(30 * MIN);
	await watch.tick(w.facts, w.caps);
	assert.equal(w.towers.length, 1, "once per 2 hours");
});

test("a dead holder's claim returns at 30 minutes with its journal's progress; a completed one is marked done", async () => {
	const w = world(), watch = createPoolWatch(w.deps);
	const it = postItem(w.dir, { project: w.r.sb, task: { subject: "w" }, by: "boss", now: w.at() }), c = claimItem(w.dir, w.key, it.id, { by: "dead-1", now: w.at() });
	assert.ok(!("refusal" in c));
	updateItem(w.dir, w.key, it.id, 1, (x) => ({ ...x, claim: { ...x.claim!, imported: w.at() } }));
	journal(w, "dead-1", { id: 1, subject: "w", status: "in_progress", owner: "w1", evidence: [{ command: "npm test", sha: "abc", result: "fail", at: "2026-12-02T00:00:00Z" }], metadata: { pool: { key: w.key, item: it.id, claim: 1 } } });
	await watch.tick(w.facts, w.caps);
	assert.equal(readItem(w.dir, w.key, it.id)!.state, "claimed", "inside the revive window");
	w.step(31 * MIN);
	await watch.tick(w.facts, w.caps);
	const back = readItem(w.dir, w.key, it.id)!;
	assert.equal(back.state, "open");
	assert.deepEqual(back.task.evidence, [{ command: "npm test", sha: "abc", result: "fail", at: "2026-12-02T00:00:00Z" }]);
	assert.equal(back.task.owner, undefined);
	const it2 = postItem(w.dir, { project: w.r.sb, task: { subject: "w2" }, by: "boss", now: w.at() });
	claimItem(w.dir, w.key, it2.id, { by: "dead-2", now: w.at() });
	journal(w, "dead-2", { id: 1, subject: "w2", status: "completed", evidence: [{ command: "npm test", sha: "def", result: "pass", at: "2026-12-02T00:00:00Z" }], metadata: { pool: { key: w.key, item: it2.id, claim: 1 } } });
	w.step(31 * MIN);
	await watch.tick(w.facts, w.caps);
	await watch.tick(w.facts, w.caps);
	const done = readItem(w.dir, w.key, it2.id)!;
	assert.equal(done.state, "done");
	assert.equal(done.last!.sha, "def");
});

test("a closed-out holder's claim waits for taken or 24 h; a claim not imported is reminded at 10 and returned at 30; a script whose pid ended returns", async () => {
	const w = world(), watch = createPoolWatch(w.deps);
	const a = postItem(w.dir, { project: w.r.sb, task: { subject: "closed" }, by: "boss", now: w.at() });
	claimItem(w.dir, w.key, a.id, { by: "gone-1", now: w.at() });
	const file = journal(w, "gone-1", { id: 1, subject: "closed", status: "pending", metadata: { pool: { key: w.key, item: a.id, claim: 1 } } });
	mkdirSync(join(w.dir, "closeouts"), { recursive: true });
	writeFileSync(closeoutPath(w.dir, file), JSON.stringify({ v: 1, at: w.at(), step: "closed", main: { session: "gone-1", file, name: "gone", workspace: "w1" }, role: null, lineage: [file], runs: [] }));
	w.main("live-1", { paneStatus: "working" });
	const b = postItem(w.dir, { project: w.r.sb, task: { subject: "unimported" }, by: "boss", now: w.at() });
	claimItem(w.dir, w.key, b.id, { by: "live-1", now: w.at() });
	const s = postItem(w.dir, { project: w.r.sb, task: { subject: "script" }, by: "boss", now: w.at() });
	claimItem(w.dir, w.key, s.id, { by: "script:cron", now: w.at(), pid: 2_147_483_000, lease: w.at() + 3_600_000 });
	await watch.tick(w.facts, w.caps);
	assert.equal(readItem(w.dir, w.key, s.id)!.state, "open", "the script's pid is gone");
	w.step(11 * MIN);
	await watch.tick(w.facts, w.caps);
	assert.equal(w.told.filter((t) => t.to === "live-1" && t.text.includes(b.id)).length, 1, "reminded once at 10 min");
	w.step(20 * MIN);
	await watch.tick(w.facts, w.caps);
	assert.equal(readItem(w.dir, w.key, b.id)!.state, "open", "returned at 30");
	assert.equal(readItem(w.dir, w.key, a.id)!.state, "claimed", "closed out under 24 h: held");
	w.step(24 * 60 * MIN);
	await watch.tick(w.facts, w.caps);
	assert.equal(readItem(w.dir, w.key, a.id)!.state, "open", "24 h");
});

test("a standing item held after three returns in a row tells its poster and the project's tower once", async () => {
	const w = world(), watch = createPoolWatch(w.deps);
	w.main("poster-1", { paneStatus: "working" });
	const s = postItem(w.dir, { project: w.r.sb, task: { subject: "nightly" }, by: "session:poster-1", now: w.at(), every: 86_400_000 });
	for (let i = 0; i < 3; i++) {
		claimItem(w.dir, w.key, s.id, { by: "script:cron", now: w.at(), pid: 2_147_483_000, lease: w.at() + 60_000 });
		await watch.tick(w.facts, w.caps);
	}
	const held = readItem(w.dir, w.key, s.id)!;
	assert.equal(held.returns, 3);
	assert.ok(held.due! >= w.at() + 2 * 3_600_000 - 1);
	const poster = w.told.filter((t) => t.to === "poster-1" && t.text.includes(s.id)), tower = w.towers.filter((t) => t.text.includes(s.id) && t.text.startsWith("pool_held"));
	assert.equal(poster.length, 1);
	assert.equal(tower.length, 1);
	assert.equal(tower[0]!.workspace, "w1");
	await watch.tick(w.facts, w.caps);
	assert.equal(w.told.filter((t) => t.to === "poster-1" && t.text.includes(s.id)).length, 1, "once");
});

test("F005: an item whose after is done is offered, and raises no false pool_waits", async () => {
	const w = world(), watch = createPoolWatch(w.deps);
	w.main("idle-5");
	const a = postItem(w.dir, { project: w.r.sb, task: { subject: "first" }, by: "boss", now: w.at() });
	claimItem(w.dir, w.key, a.id, { by: "x", now: w.at() });
	finishItem(w.dir, w.key, a.id, { n: 1, now: w.at() });
	const b = postItem(w.dir, { project: w.r.sb, task: { subject: "second" }, by: "boss", now: w.at(), after: [a.id] });
	await watch.tick(w.facts, w.caps);
	assert.ok(w.told.some((t) => t.to === "idle-5" && t.text.includes(b.id)));
});

test("F006: a revived holder's dead mark clears, so a second death gets its own 30 minutes", async () => {
	const w = world(), watch = createPoolWatch(w.deps);
	const it = postItem(w.dir, { project: w.r.sb, task: { subject: "w" }, by: "boss", now: w.at() });
	claimItem(w.dir, w.key, it.id, { by: "h6", now: w.at() });
	updateItem(w.dir, w.key, it.id, 1, (x) => ({ ...x, claim: { ...x.claim!, imported: w.at() } }));
	journal(w, "h6", { id: 1, subject: "w", status: "pending", metadata: { pool: { key: w.key, item: it.id, claim: 1 } } });
	await watch.tick(w.facts, w.caps);
	w.step(10 * MIN);
	w.main("h6", { paneStatus: "working" });
	await watch.tick(w.facts, w.caps);
	assert.equal(readItem(w.dir, w.key, it.id)!.claim!.deadSince, undefined, "cleared when seen live");
	w.facts.length = 0;
	w.step(110 * MIN);
	await watch.tick(w.facts, w.caps);
	assert.equal(readItem(w.dir, w.key, it.id)!.state, "claimed", "a new death waits its 30 minutes");
});

test("F007: a claim made for a main still opening is held until its opening deadline", async () => {
	const w = world(), watch = createPoolWatch(w.deps);
	const it = postItem(w.dir, { project: w.r.sb, task: { subject: "w" }, by: "boss", now: w.at() });
	claimItem(w.dir, w.key, it.id, { by: "reserved-7", now: w.at(), opening: w.at() + 15 * MIN });
	await watch.tick(w.facts, w.caps);
	assert.equal(readItem(w.dir, w.key, it.id)!.state, "claimed", "the new pi has not joined yet");
	w.step(16 * MIN);
	await watch.tick(w.facts, w.caps);
	assert.equal(readItem(w.dir, w.key, it.id)!.state, "open", "past the deadline with no main");
});

test("F015: the holder of a dropped item is told once, and the item keeps no claim after", async () => {
	const w = world(), watch = createPoolWatch(w.deps);
	w.main("h15", { paneStatus: "working" });
	const it = postItem(w.dir, { project: w.r.sb, task: { subject: "w" }, by: "boss", now: w.at() });
	claimItem(w.dir, w.key, it.id, { by: "h15", now: w.at() });
	updateItem(w.dir, w.key, it.id, undefined, (x) => ({ ...x, state: "dropped", history: [...x.history, { at: w.at(), what: "dropped", by: "boss" }] }));
	await watch.tick(w.facts, w.caps);
	await watch.tick(w.facts, w.caps);
	assert.equal(w.told.filter((t) => t.to === "h15" && t.text.includes(it.id)).length, 1);
	assert.equal(readItem(w.dir, w.key, it.id)!.claim, undefined);
	assert.doesNotMatch(staleText(readItem(w.dir, w.key, it.id)!), /claimed by/);
});

test("R2-F004: an item stuck behind a live lock is skipped at once, and the look goes on to offer the others", async () => {
	const { startedLater, startOf } = await import("../src/startof.ts");
	await startedLater(process.pid);
	const w = world(), watch = createPoolWatch(w.deps);
	w.main("idle-r4");
	const stuck = postItem(w.dir, { project: w.r.sb, task: { subject: "stuck" }, by: "boss", now: w.at() - 3 * MIN });
	claimItem(w.dir, w.key, stuck.id, { by: "gone", now: w.at() });
	updateItem(w.dir, w.key, stuck.id, undefined, (x) => ({ ...x, state: "dropped" }));
	const other = postItem(w.dir, { project: w.r.sb, task: { subject: "other" }, by: "boss", now: w.at() });
	const lock = join(w.dir, "pool", w.key, "items", `${stuck.id}.lock`);
	mkdirSync(lock, { recursive: true });
	writeFileSync(join(lock, "owner"), JSON.stringify({ pid: process.pid, token: "busy", started: startOf(process.pid) }));
	const t0 = Date.now();
	await watch.tick(w.facts, w.caps);
	assert.ok(Date.now() - t0 < 1000, "no spin");
	assert.ok(w.told.some((t) => t.to === "idle-r4" && t.text.includes(other.id)));
});

test("R2-F007: the start sweep posts only moves from a main (a role record or a topic), not a child's", async () => {
	const w = world(), moves = mkdtempSync(join(tmpdir(), "sb-poolwatch-moves-"));
	writeFileSync(join(moves, "kid.json"), JSON.stringify({ kind: "todo/move-v1", moveId: "kid", from: "child-1", to: "pool", tasks: [{ id: 1, subject: "child", status: "pending" }] }));
	const file = join(w.dir, "sessions", "2026-12-02T00-00-00-000Z_main-7.jsonl");
	mkdirSync(join(w.dir, "roles"), { recursive: true });
	writeFileSync(recordPath(w.dir, file), JSON.stringify({ role: "main", pane: "w:p", tab: "w:t", workspace: "w", file, at: 1 }));
	writeFileSync(join(moves, "main.json"), JSON.stringify({ kind: "todo/move-v1", moveId: "main", from: "main-7", to: "pool", tasks: [{ id: 1, subject: "main's", status: "pending" }] }));
	const watch = createPoolWatch({ ...w.deps, ledgerMoves: moves });
	await watch.tick(w.facts, w.caps);
	const { readItems } = await import("../src/pool/store.ts");
	assert.deepEqual(readItems(w.dir, w.key).map((i) => i.task.subject), ["main's"]);
});
