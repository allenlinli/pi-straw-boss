import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { run } from "../src/server/cli.ts";
import { fileOf, LOCK_MAX_MS, takeLock, towerId, writeRecord } from "../src/server/record.ts";
import { createRuns } from "../src/server/runs.ts";
import { pruneState } from "../src/server/stateprune.ts";
import { addNote, readTimer, writeRun, writeTimer } from "../src/server/towerrunstore.ts";
import { appendEvent, appendQuiet, deleteService, KEEP_MS, parkEvent, purgeAll, purgeQueues, readQueue, type QueuedEvent, type ServiceRecord, towerDir, updateEvent, writeService } from "../src/server/towerstore.ts";
import { openSeen } from "../src/server/towerseen.ts";
import { ServerWorld, until } from "./server-world.ts";

const ws = "wA", at = "2026-12-01T03:05:00.000Z", time = Date.parse(at);
const name = (e: QueuedEvent) => `${String(e.seq).padStart(10, "0")}-${e.id}.json`;
interface Plan { snapshot: string; rows: { id: string; sha256: string }[] }
function rig(t: TestContext) {
	const world = new ServerWorld(), { slot, env, stateDir } = world;
	t.after(() => world.close());
	const ctx = world.ctx({ now: () => time, by: "cli queue" });
	const service: ServiceRecord = { workspace: ws, id: towerId(slot, ws), created: at, name: "tower", pane: "wA:p1", tab: "wA:t1", label: "A", seq: 0 };
	writeService(slot, service);
	const server = { herdr: slot.herdr, version: "test", mode: "detached" as const, pid: 42, stopped: true, log: "", socket: "test", secret: "fake", desk: false, intercom: {}, intercomId: "server" };
	writeRecord(slot, server);
	const send = (s: string, record = service) => appendEvent(slot, record, { kind: "intercom", text: `sensitive ${s}`, from: { id: "main" }, messageId: s, at });
	const base = towerDir(slot, ws), queue = join(base, "queue"), file = (e: QueuedEvent) => join(queue, name(e));
	const cli = async (args: string[], workspace = ws) => {
		let out = "", err = "";
		const code = await run(["queue", "--workspace", workspace, ...args], { stateDir, env, ctx, out: x => { out += x; }, err: x => { err += x; } });
		assert.doesNotMatch(out + err, /sensitive/);
		assert.equal(world.spawned.length, 0);
		return { code, out, err };
	};
	const ok = async (...args: string[]) => {
		const result = await cli(args);
		assert.equal(result.code, 0, result.err);
		return JSON.parse(result.out) as Plan;
	};
	const refuse = async (pattern: RegExp, ...args: string[]) => {
		const result = await cli(args);
		assert.notEqual(result.code, 0);
		assert.match(result.err, pattern);
	};
	const restart = async (during?: (runs: ReturnType<typeof createRuns>) => Promise<void>) => {
		const runs = createRuns({ slot, now: () => time, enabled: () => false, log: ctx.log, max: () => 1, model: () => undefined, sleep: async () => {}, run: async () => assert.fail("no Herdr"),
			append: (s, ref, event) => appendEvent(s, ref, event, 1) });
		try {
			runs.attach({ workspace: ws, record: () => service, live: () => true, proven: async () => true, cwd: async () => world.root, towerKey: async () => undefined,
				yieldPane: async () => {}, freed: () => {}, brief: async () => ({ text: "", digestKeys: [] }), clearDigest: async () => {}, allyBrief: async () => ({ text: "" }), allyLine: item => item.text });
			await during?.(runs);
			return { offered: runs.queue(ws).map(e => e.id), parked: runs.status(ws)!.parked.map(e => e.id) };
		} finally { await runs.stop(); }
	};
	const close = () => deleteService(slot, ws);
	const reopen = () => {
		Object.assign(service, { created: new Date(time + 5 * KEEP_MS).toISOString(), label: "Beta", seq: 0 });
		writeService(slot, service);
	};
	return { world, slot, ctx, service, server, send, base, queue, file, cli, ok, refuse, restart, close, reopen };
}

test("dry run is read only; quarantine matches original bytes, not a live queue, and restore only offers review", async t => {
	const r = rig(t), old = r.send("old"), other = r.send("other", { ...r.service, workspace: "wB", id: towerId(r.slot, "wB") });
	const original = Buffer.from(`  ${JSON.stringify(old)}\r\n`);
	writeFileSync(r.file(old), original);
	const listing = readdirSync(r.base, { recursive: true });
	const plan = await r.ok("--dry-run");
	assert.deepEqual(await r.ok("--dry-run"), plan);
	assert.deepEqual(readdirSync(r.base, { recursive: true }), listing);
	assert.deepEqual(plan.rows.map(e => e.id), [old.id]);
	assert.match(plan.rows[0]!.sha256, /^[a-f0-9]{64}$/);
	const fresh = r.send("concurrent");
	await r.ok("--quarantine", plan.snapshot);
	assert.deepEqual(await r.restart(), { offered: [fresh.id], parked: [] });
	assert.deepEqual(readQueue(r.slot, "wB"), [other]);
	assert.equal(openSeen(r.slot, ws, () => time + 3 * KEEP_MS).check("main", "old~r1", old.text), "seen");
	const dir = join(r.base, "quarantine", plan.snapshot), archived = join(dir, name(old));
	assert.deepEqual(readFileSync(archived), original);
	assert.equal(statSync(dir).mode & 0o777, 0o700);
	for (const entry of readdirSync(dir)) assert.equal(statSync(join(dir, entry)).mode & 0o777, 0o600);
	await r.ok("--restore", plan.snapshot);
	purgeQueues(r.slot, time + 100 * KEEP_MS);
	assert.deepEqual(await r.restart(), { offered: [fresh.id], parked: [old.id] });
	assert.deepEqual(readFileSync(archived), original);
	assert.equal(readQueue(r.slot, ws, true)[0]?.again, undefined);
	purgeAll(r.slot);
	assert.deepEqual(readFileSync(archived), original, "the archive is not a service queue");
});

test("named selection does not sweep up older neighbours and a second restore cannot resurrect an explicit drop", async t => {
	const r = rig(t), left = r.send("left"), right = r.send("right"), ids = ["--ids", right.id];
	const p = await r.ok("--dry-run", ...ids);
	assert.deepEqual(p.rows.map(e => e.id), [right.id]);
	await r.ok("--quarantine", p.snapshot, ...ids);
	assert.deepEqual(readQueue(r.slot, ws), [left]);
	await r.ok("--restore", p.snapshot);
	fs.unlinkSync(r.file(right));
	await r.refuse(/review|already/, "--restore", p.snapshot);
	assert.deepEqual(await r.restart(), { offered: [left.id], parked: [] });
});

test("a byte change, settlement, new claim or different service invalidates the entire selection, even the unchanged prefix", async t => {
	for (const change of ["bytes", "taken", "service", "acted", "note", "duplicate"] as const) {
		const r = rig(t), first = r.send("first"), last = r.send("last"), p = await r.ok("--dry-run");
		if (change === "bytes") fs.appendFileSync(r.file(last), " ");
		if (change === "taken") updateEvent(r.slot, ws, { ...last, taken: { run: "somebody", at } });
		if (change === "service") writeService(r.slot, { ...r.service, created: "2026-12-02T00:00:00Z" });
		if (change === "acted") writeRun(r.slot, { id: "ended", workspace: ws, kind: "local", agent: "a", pane: "p", startedAt: at, outcome: "quit", events: [last.id], acted: [last.id] });
		if (change === "note") addNote(r.slot, ws, { kind: "local", run: "gone", at, note: "done", covers: [last.id] });
		if (change === "duplicate") r.send("last");
		await r.refuse(/snapshot|changed|ambiguous/, "--quarantine", p.snapshot);
		assert.ok(existsSync(r.file(first)) && existsSync(r.file(last)), change);
	}
});

test("taken, settled, ambiguous legacy owners, parked and stale rows do not enter the plan", async t => {
	const r = rig(t), keep = r.send("ok"), taken = r.send("taken"), done = r.send("done"), ambiguous = r.send("legacy"), stale = r.send("stale");
	updateEvent(r.slot, ws, { ...taken, taken: { run: "owner", at } });
	updateEvent(r.slot, ws, { ...stale, drop: true });
	parkEvent(r.slot, ws, r.send("parked"));
	const rec = { id: "owner", workspace: ws, kind: "local" as const, agent: "a", pane: "p", startedAt: at, outcome: "quit" as const, events: [taken.id, done.id], acted: [done.id] };
	writeRun(r.slot, rec);
	writeRun(r.slot, { ...rec, id: "legacy", events: [ambiguous.id], acted: undefined });
	const before = readQueue(r.slot, ws).slice(1), parked = readQueue(r.slot, ws, true);
	const p = await r.ok("--dry-run");
	assert.deepEqual(p.rows.map(e => e.id), [keep.id]);
	await r.ok("--quarantine", p.snapshot);
	assert.deepEqual(readQueue(r.slot, ws), before);
	assert.deepEqual(readQueue(r.slot, ws, true), parked);
});

test("only the local owner gate can read; writes require an offline service, no pending run and the start lock", async t => {
	const r = rig(t), row = r.send("one"), gate = r.ctx.gate;
	r.ctx.gate = () => { throw new Error("foreign owner"); };
	assert.equal((await r.cli(["--dry-run"])).code, 3);
	r.ctx.gate = gate;
	const p = await r.ok("--dry-run"), args = ["--quarantine", p.snapshot];
	for (const w of ["@head", "../wA", "wB"]) assert.notEqual((await r.cli(args, w)).code, 0);
	r.world.live.add(r.server.pid);
	await r.refuse(/stop|live|active/, ...args);
	r.world.live.clear();
	writeRecord(r.slot, { ...r.server, stopped: false });
	await r.refuse(/stop/, ...args);
	writeRecord(r.slot, r.server);
	const lock = await takeLock(r.slot, "concurrent start", r.ctx.lock);
	try { await r.refuse(/lock|start/, ...args); } finally { lock.release(); }
	writeRun(r.slot, { id: "live", workspace: ws, kind: "local", agent: "tower", pane: "p", startedAt: at, claimed: true, events: [] });
	await r.refuse(/run/, ...args);
	assert.ok(existsSync(r.file(row)));
});

test("unsafe links and damaged ownership evidence fail closed, not as an empty history", async t => {
	for (const danger of ["link", "run", "note", "alias"]) {
		const r = rig(t), e = r.send("one"), p = await r.ok("--dry-run");
		if (danger === "link") { const copy = join(r.base, "outside"); fs.renameSync(r.file(e), copy); symlinkSync(copy, r.file(e)); }
		if (danger === "run") { mkdirSync(join(r.base, "runs")); writeFileSync(join(r.base, "runs", "broken.json"), "{"); }
		if (danger === "note") writeFileSync(join(r.base, "notes.jsonl"), "{");
		if (danger === "alias") symlinkSync(r.queue, join(r.base, "quarantine"));
		assert.notEqual((await r.cli(["--quarantine", p.snapshot])).code, 0, danger);
		assert.ok(existsSync(r.file(e)));
	}
});

test("QH-F001: a reused Herdr workspace id never offers an older tower's stale queue, and the owner can still recover it", async t => {
	const r = rig(t), e = r.send("Alpha"), original = readFileSync(r.file(e));
	r.close();
	fs.utimesSync(r.file(e), new Date(at), new Date(at));
	purgeQueues(r.slot, time + 5 * KEEP_MS);
	r.reopen();
	assert.deepEqual(await r.restart(), { offered: [], parked: [] });
	assert.deepEqual(readFileSync(r.file(e)), original);
	assert.equal(openSeen(r.slot, ws, () => time + 5 * KEEP_MS).check("main", "Alpha~r1", e.text), "seen");
	const p = await r.ok("--dry-run"), fresh = r.send("Beta");
	assert.deepEqual(p.rows.map(e => e.id), [e.id]);
	await r.ok("--quarantine", p.snapshot);
	await r.ok("--restore", p.snapshot);
	assert.deepEqual(await r.restart(), { offered: [fresh.id], parked: [e.id] });
});

test("QH-F001: a reused id also hides prior parks, including legacy ones; only review copies return", async t => {
	const r = rig(t), current = r.send("current"), legacy = r.send("legacy"), taken = r.send("taken");
	parkEvent(r.slot, ws, current);
	updateEvent(r.slot, ws, { ...taken, taken: { run: "owner", at } });
	const older = join(r.queue, "parked");
	mkdirSync(older);
	fs.renameSync(r.file(legacy), join(older, name(legacy)));
	for (const path of [r.file(current), join(older, name(legacy)), r.file(taken)]) fs.utimesSync(path, new Date(at), new Date(at));
	r.close(); r.reopen();
	assert.deepEqual(await r.restart(), { offered: [], parked: [] });
	const p = await r.ok("--dry-run");
	assert.deepEqual(p.rows.map(e => e.id), [current.id, legacy.id]);
	await r.ok("--quarantine", p.snapshot);
	await r.ok("--restore", p.snapshot);
	assert.deepEqual(await r.restart(), { offered: [], parked: [current.id, legacy.id] });
	assert.equal(JSON.parse(readFileSync(r.file(taken), "utf8")).taken.run, "owner");
});

test("QH-F002: a closed tower needs its own preview; a subsequent reopen preserves its archive and sequence numbers", async t => {
	const r = rig(t), old = r.send("Alpha"), live = await r.ok("--dry-run");
	r.close();
	await r.refuse(/snapshot|changed/, "--quarantine", live.snapshot);
	const p = await r.ok("--dry-run");
	assert.notEqual(p.snapshot, live.snapshot);
	await r.ok("--quarantine", p.snapshot);
	assert.ok(!existsSync(join(r.base, "service.json")));
	r.reopen();
	const fresh = r.send("Beta");
	assert.ok(fresh.seq > old.seq);
	await r.ok("--restore", p.snapshot);
	assert.deepEqual(await r.restart(), { offered: [fresh.id], parked: [old.id] });
});

test("QH-F002: a copied workspace folder is not the archive owner, even under the original path", async t => {
	const r = rig(t);
	r.send("one");
	const p = await r.ok("--dry-run");
	await r.ok("--quarantine", p.snapshot);
	fs.renameSync(r.base, `${r.base}-old`);
	fs.cpSync(`${r.base}-old`, r.base, { recursive: true });
	await r.refuse(/changed|owner/, "--restore", p.snapshot);
});

test("quiet replacement does not inherit crash, retry or stale marks", t => {
	const r = rig(t), e = { kind: "notice" as const, at, text: "one", messageId: "quiet" };
	const old = appendQuiet(r.slot, ws, e);
	updateEvent(r.slot, ws, { ...old, flag: "crash", crashes: 1, again: true, drop: true });
	assert.deepEqual(appendQuiet(r.slot, ws, { ...e, text: "two" }), { ...old, text: "two" });
});

for (const mode of ["restart", "reopen", "legacy reopen"]) for (const phase of ["--quarantine", "--restore"]) test(`interrupted ${phase} hides the whole snapshot on ${mode}; retry keeps later arrivals and original bytes`, async t => {
	const r = rig(t), pair = [r.send("a"), r.send("b")];
	if (mode === "legacy reopen") {
		const dir = join(r.queue, "parked"), file = join(dir, name(pair[1]!));
		mkdirSync(dir);
		fs.renameSync(r.file(pair[1]!), file);
		fs.utimesSync(file, new Date(at), new Date(at));
		r.close(); r.reopen();
	}
	const p = await r.ok("--dry-run");
	if (phase === "--restore") await r.ok("--quarantine", p.snapshot);
	const rename = fs.renameSync;
	let moved = 0;
	fs.renameSync = (src, dst) => {
		if (pair.some(e => String(dst).endsWith(name(e))) && ++moved === 2) throw new Error("interrupted");
		rename(src, dst);
	};
	syncBuiltinESMExports();
	try { await r.refuse(/interrupted/, phase, p.snapshot); } finally { fs.renameSync = rename; syncBuiltinESMExports(); }
	assert.equal(moved, 2);
	assert.ok(!existsSync(fileOf(r.slot, "lock")));
	if (mode !== "restart") { r.close(); r.reopen(); }
	const seen = openSeen(r.slot, ws, () => time + 7 * KEEP_MS);
	assert.equal(seen.check("main", "b~r1", pair[1]!.text), "seen");
	assert.equal(seen.check("main", "later", "sensitive later"), "new");
	const fresh = r.send("later");
	assert.deepEqual(await r.restart(), { offered: [fresh.id], parked: [] });
	await r.ok(phase, p.snapshot);
	if (phase === "--quarantine") await r.ok("--restore", p.snapshot);
	assert.deepEqual(await r.restart(), { offered: [fresh.id], parked: pair.map(e => e.id) });
	for (const e of pair) assert.equal(readFileSync(join(r.base, "quarantine", p.snapshot, name(e)), "utf8"), JSON.stringify(e));
});

test("a full queue reports notice backpressure, keeps a due follow-up and admits it after a restart with room", async t => {
	const r = rig(t), first = r.send("waiting"), timer = { at: time - 1, asked: at };
	writeTimer(r.slot, ws, timer);
	await r.restart(async runs => {
		assert.equal(runs.notice(ws, "new notice", "new"), false);
		await until(() => existsSync(fileOf(r.slot, "log")) && /timer/.test(readFileSync(fileOf(r.slot, "log"), "utf8")), "a full queue deferred the timer");
		assert.deepEqual(readTimer(r.slot, ws), timer);
		assert.deepEqual(readQueue(r.slot, ws), [first]);
	});
	const p = await r.ok("--dry-run");
	await r.ok("--quarantine", p.snapshot);
	await r.restart(async () => { await until(() => !readTimer(r.slot, ws), "the due follow-up entered the queue"); });
	assert.deepEqual(readQueue(r.slot, ws).map(e => e.kind), ["timer"]);
});

test("a live queue writer and an old but live starter cannot steal each other's lock", async t => {
	const r = rig(t);
	r.send("row");
	const p = await r.ok("--dry-run"), old = { ...r.ctx.lock, now: () => time - LOCK_MAX_MS - 1 };
	const writer = await takeLock(r.slot, "cli queue", old);
	try { await assert.rejects(takeLock(r.slot, "cli up", r.ctx.lock), /start|lock/); } finally { writer.release(); }
	const starter = await takeLock(r.slot, "cli up", old);
	try { await r.refuse(/start|lock/, "--quarantine", p.snapshot); } finally { starter.release(); }
});

test("a changed archive or a same-id arrival cannot be overwritten on restore", async t => {
	for (const fault of ["archive", "collision"]) {
		const r = rig(t), e = r.send("before"), p = await r.ok("--dry-run");
		await r.ok("--quarantine", p.snapshot);
		if (fault === "archive") fs.appendFileSync(join(r.base, "quarantine", p.snapshot, name(e)), " ");
		else r.send("before");
		const before = readQueue(r.slot, ws);
		await r.refuse(/changed/, "--restore", p.snapshot);
		assert.deepEqual(readQueue(r.slot, ws), before);
		assert.deepEqual(readQueue(r.slot, ws, true), []);
	}
});

test("a stale workspace prune leaves queues and quarantine evidence alone", async t => {
	const r = rig(t), e = r.send("unresolved");
	const sweep = (now: number) => pruneState({ slot: r.slot, env: r.world.env, now: () => now, panes: async () => [], sessions: async () => [], workspaces: async () => [] });
	await sweep(time);
	assert.equal((await sweep(time + 15 * KEEP_MS)).tower.remove, 0);
	assert.ok(existsSync(r.file(e)));
	const p = await r.ok("--dry-run");
	await r.ok("--quarantine", p.snapshot);
	assert.equal((await sweep(time + 30 * KEEP_MS)).tower.remove, 0);
	assert.ok(existsSync(join(r.base, "quarantine", p.snapshot, name(e))));
});
