import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { noticeRows } from '../gui/towermodel.ts';
import { towerRows } from '../gui/towerstate.ts';
import { queueHold } from "../src/server/queuehold.ts";
import { entryName } from "../src/server/queuejournal.ts";
import { fileOf, towerId } from "../src/server/record.ts";
import { createRuns } from "../src/server/runs.ts";
import { appendEvent, appendQuiet, parkEvent, readQueue, readService, removeEvent, towerDir, updateEvent, writeService } from "../src/server/towerstore.ts";
import { ServerWorld } from "./server-world.ts";
import { requeueRig, type Event } from "./requeue-rig.ts";

const ws = "wA", at = "2026-12-01T03:05:00.000Z", text = "private sample", key = (i: number) => `capacity:stale:session:${i}`;
const notice = (i: number) => ({ kind: "notice" as const, text, messageId: key(i), at });
function rig(t: TestContext, max = 10) {
	const world = new ServerWorld(), { slot } = world;
	const service = { workspace: ws, id: towerId(slot, ws), created: at, name: "tower", pane: "wA:p1", tab: "wA:t1", label: "A", seq: 0 };
	writeService(slot, service);
	let elapsed = 0;
	const base = towerDir(slot, ws), rows = () => readQueue(slot, ws), now = () => Date.parse(at) + elapsed;
	const start = () => {
		const record = readService(slot, ws)!;
		const runs = createRuns({ slot, now, enabled: () => false, log: world.ctx().log, max: () => 1, model: () => undefined,
			sleep: async () => {}, run: async () => assert.fail("no Herdr"), append: (s, ref, event) => appendEvent(s, ref, event, max) });
		runs.attach({ workspace: ws, record: () => record, live: () => true, proven: async () => true, cwd: async () => world.root, towerKey: async () => undefined,
			yieldPane: async () => {}, freed: () => {}, brief: async () => ({ text: "", digestKeys: [] }), clearDigest: async () => {}, allyBrief: async () => ({ text: "" }), allyLine: item => item.text });
		return runs;
	};
	let runs = start();
	t.after(async () => { await runs.stop(); await world.close(); });
	const request = (messageId: string) => appendEvent(slot, service, { kind: "intercom", from: { id: "sender" }, messageId, text, note: "guidance", dlv: "original", at }, max);
	return { slot, base, rows, request, service, advance: (ms: number) => elapsed += ms, status: () => runs.status(ws), restart: async () => { await runs.stop(); runs = start(); }, send: (k: string, body = text) => runs.notice(ws, body, k), log: () => readFileSync(fileOf(slot, "log"), "utf8") };
}

test("a notice flood leaves request capacity at both limits, logs refusal without text and never spends the reserved sequence", t => {
	const r = rig(t);
	for (let i = 0; i < 9; i++) assert.ok(r.send(`private key ${i}`));
	const before = r.rows();
	assert.equal(r.send("private key 9"), false);
	assert.throws(() => appendQuiet(r.slot, ws, notice(1), 10), /reserved/);
	assert.ok(r.send("private key 0"), "retry still succeeds");
	assert.deepEqual(r.rows(), before);
	assert.equal(r.request("last").seq, 9);
	assert.match(r.log(), /reserved/);
	assert.doesNotMatch(r.log(), /private/);
	for (const row of r.rows()) parkEvent(r.slot, ws, row);
	for (let i = 10; i < 19; i++) parkEvent(r.slot, ws, r.request(String(i)));
	assert.equal(r.send("also full with parks"), false);
	assert.equal(r.request("reserved").seq, 19);
	assert.equal(readQueue(r.slot, ws, true).length, 19);
});

test("only exact retries and adjacent equal periodic samples share a row, even across restart", async t => {
	const r = rig(t);
	assert.ok(r.send(key(1)));
	const first = r.rows()[0]!;
	assert.ok(r.send(key(2)));
	await r.restart();
	assert.ok(r.send(key(2)));
	assert.deepEqual(r.rows(), [{ ...first, repeats: [{ at, messageId: key(2) }] }]);
	assert.match(r.log(), /coalesced/);
	assert.match(r.log(), /duplicate/);
	const request = r.request(key(3));
	for (const k of [key(3), "capacity:stale:other:4", "capacity:quota:other:5", "capacity:quota:other:6"]) assert.ok(r.send(k));
	assert.deepEqual(r.rows().map(e => e.messageId), [key(1), request.messageId, key(3), "capacity:stale:other:4", "capacity:quota:other:5", "capacity:quota:other:6"]);
	assert.deepEqual(r.rows()[1], request);
});

test("a reused key cannot hide changed evidence; the next occurrence after settlement gets a fresh id", t => {
	const r = rig(t);
	assert.ok(r.send("tool:prefix", "failed A"));
	assert.ok(r.send("tool:prefix", "failed B"));
	assert.deepEqual(r.rows().map(e => e.text), ["failed A", "failed B"]);
	const first = r.rows()[0]!;
	removeEvent(r.slot, ws, first);
	assert.ok(r.send("tool:prefix", first.text));
	assert.notEqual(r.rows().at(-1)!.id, first.id);
});

test("quiet copies keep distinct senders, text, notes and delivery evidence; a retry does not reset a return", t => {
	const r = rig(t), e = { ...notice(1), from: { id: "head" }, note: "first", dlv: "key" };
	const first = { ...appendQuiet(r.slot, ws, e), crashes: 1, flag: "returned" as const, again: true as const };
	updateEvent(r.slot, ws, first);
	for (const v of [e, { ...e, text: "changed" }, { ...e, from: { id: "other" } }, { ...e, note: "changed" }, { ...e, dlv: "changed" }]) appendQuiet(r.slot, ws, v);
	assert.deepEqual(r.rows()[0], first);
	assert.equal(r.rows().length, 5);
});

test("T29R-F001: parking again at hour 23 renews the quiet copy for a service opened at hour 25 without altering its bytes", t => {
	const r = rig(t), workspace = "wB", now = Date.now(), hour = 3_600_000, first = new Date(now - 23 * hour);
	const e = { ...notice(1), messageId: "quiet:abc", at: first.toISOString(), from: { id: "head" }, text: "[parked notice from the head · ask H1]\ncheck the worktree" };
	const row = appendQuiet(r.slot, workspace, e), path = join(towerDir(r.slot, workspace), "queue", entryName(row));
	const original = `  ${JSON.stringify(row)}\r\n`;
	fs.writeFileSync(path, original);
	fs.utimesSync(path, first, first);
	appendQuiet(r.slot, workspace, { ...e, at: new Date(now).toISOString() });
	writeService(r.slot, { ...r.service, workspace, id: towerId(r.slot, workspace), created: new Date(now + 2 * hour).toISOString() });
	assert.deepEqual(readQueue(r.slot, workspace), [row]);
	assert.equal(readFileSync(path, "utf8"), original);
});

test("interruption before aggregate rename preserves the old bytes; retry after publication does not duplicate the sample", async t => {
	const r = rig(t);
	r.send(key(1));
	const path = join(r.base, "queue", entryName(r.rows()[0]!)), original = readFileSync(path), rename = fs.renameSync;
	fs.renameSync = (src, dst) => { if (dst === path) throw new Error("interrupted"); rename(src, dst); };
	syncBuiltinESMExports();
	try { assert.throws(() => r.send(key(2)), /interrupted/); } finally { fs.renameSync = rename; syncBuiltinESMExports(); }
	assert.deepEqual(readFileSync(path), original);
	await r.restart();
	assert.ok(r.send(key(2)));
	const published = readFileSync(path);
	assert.notDeepEqual(published, original);
	await r.restart();
	assert.ok(r.send(key(2)));
	assert.deepEqual(readFileSync(path), published);
});

test("a held pool notice backs off for two hours across restarts and the tower shows the count", async t => {
	const r = rig(t), k = 'pool_waits:p_123';
	r.send(k); r.send('another');
	const snapshot = queueHold(r.slot, ws, { kind: 'preview' }, Date.parse(at))!.snapshot!;
	queueHold(r.slot, ws, { kind: 'quarantine', snapshot }, Date.parse(at));
	await r.restart();
	const attempts = () => r.log().match(/outcome=held/g)?.length;
	assert.equal(r.send(k), false);
	await r.restart(); r.advance(7_199_999);
	assert.equal(r.send(k), false); assert.equal(attempts(), 1);
	r.advance(1); assert.equal(r.send(k), false); assert.equal(attempts(), 2);
	assert.match(r.status()!.notices.map(n => n.text).join(), /2 quarantined events await review/);
	const row = towerRows(r.status()).find(r => r.id === 'quarantine');
	assert.deepEqual(row?.actions, []); assert.match(JSON.stringify(row?.text), /2 quarantined events await review/);
	const said = (locale: 'en' | 'zh-TW') => noticeRows(r.status(), { locale }).find(x => x.id === 'quarantine')?.text;
	assert.match(said('en')!, /awaiting review: 2/); assert.match(said('zh-TW')!, /有 2 則事件已隔離/);
	const odd = (text: string) => { const now = r.status()!; return noticeRows({ ...now, notices: now.notices.map(n => n.id === 'quarantine' ? { ...n, text } : n) }, { locale: 'zh-TW' }).find(x => x.id === 'quarantine')?.text; };
	assert.match(odd('Cannot read quarantine count; check the queue archive.')!, /讀不到隔離事件的數量/); assert.equal(odd('words of another sb'), 'words of another sb');
	assert.deepEqual(r.rows(), []);
});

test('all pool producers back off by identity, not by key alone, and quarantine age survives restart', async t => {
	const r = rig(t), keys = ['dispatch:1', 'promote:2', 'unbound:3', 'pool_waits:p_123'];
	for (const key of keys) assert.ok(r.send(key));
	const snapshot = queueHold(r.slot, ws, { kind: 'preview' }, Date.parse(at))!.snapshot!;
	queueHold(r.slot, ws, { kind: 'quarantine', snapshot }, Date.parse(at));
	await r.restart(); const before = r.status()!.notices;
	for (const key of keys) assert.equal(r.send(key), false);
	r.advance(60_000); await r.restart();
	for (const key of keys) assert.equal(r.send(key), false);
	assert.equal(r.log().match(/outcome=held/g)?.length, keys.length);
	assert.deepEqual(r.status()!.notices, before);
	assert.ok(r.send(keys[3]!, 'different evidence'));
});

test("a quarantined or parked sample retry cannot recreate work, even under an alias", async t => {
	const r = rig(t);
	r.send(key(1)); r.send(key(2));
	const hold = (op: Parameters<typeof queueHold>[2]) => queueHold(r.slot, ws, op, Date.parse(at));
	const snapshot = hold({ kind: "preview" })!.snapshot!;
	hold({ kind: "quarantine", snapshot });
	await r.restart();
	for (const k of [key(1), key(2)]) assert.equal(r.send(k), false);
	hold({ kind: "restore", snapshot });
	await r.restart();
	for (const k of [key(1), key(2)]) assert.equal(r.send(k), false);
	assert.deepEqual(r.rows(), []);
	assert.equal(readQueue(r.slot, ws, true).length, 1);
});

const live = requeueRig();
test("an offer freezes the sample group and a claimed retry never creates another event", async () => {
	const s = await live.started(), runs = live.world.expose!.runs;
	runs.notice(ws, text, key(1));
	const run = await live.claimed(s, 1);
	assert.ok(runs.notice(ws, text, key(1)));
	assert.equal(runs.queue(ws).length, 0);
	runs.notice(ws, text, key(2));
	runs.notice(ws, text, key(3));
	const offered = (await run.poll()).event as Event;
	assert.match(offered.text, /2 identical/);
	assert.ok(runs.notice(ws, text, key(4)));
	assert.deepEqual((await run.poll()).event, offered);
	assert.deepEqual((await run.take()).map(e => e.text), [offered.text, text]);
	assert.ok(runs.notice(ws, text, key(3)));
	assert.deepEqual(await run.take(), []);
});
