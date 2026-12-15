import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendEvent, appendQuiet, bindDir, parkEvent, removeEvent, unparkEvent, updateEvent, deleteService, HEAD_KEY, headDir, KEEP_MS, listServices, MAX_QUEUE, purgeAll, purgeQueues, putLedger, queueLength, readLedger, readQueue, readService, type ServiceRecord, towerDir, unbindDir, writeService } from "../src/server/towerstore.ts";
import type { Slot } from "../src/server/record.ts";

const slotIn = () => ({ dir: mkdtempSync(join(tmpdir(), "psb-tq-")) }) as Slot;
const service = (): ServiceRecord => ({ workspace: "wA", label: "A", id: "sb-tower-wa", name: "tower · A", pane: "wA:p1", tab: "wA:t1", created: "x", seq: 0 });
const event = (n: number) => ({ kind: "intercom" as const, from: { id: "x" }, text: `t${n}`, at: "now", messageId: `m${n}` });

test("a full queue refuses new work before acknowledgement without evicting or spending a sequence number", () => {
	const slot = slotIn(), svc = service();
	for (let n = 0; n < 10; n++) appendEvent(slot, svc, event(n), 10);
	const waiting = readQueue(slot, "wA");
	assert.throws(() => appendEvent(slot, svc, event(10), 10), /full/);
	assert.deepEqual(readQueue(slot, "wA"), waiting);
	assert.equal(readService(slot, "wA")?.seq, 10);
	removeEvent(slot, "wA", waiting[0]!);
	assert.equal(appendEvent(slot, svc, event(11), 10).seq, 10);
	assert.ok(MAX_QUEUE >= 100);
});

test("a day cannot settle an event: waiting, taken, returned, parked, quiet and Deliver again survive", () => {
	const slot = slotIn(), svc = service();
	appendEvent(slot, svc, event(1));
	appendEvent(slot, svc, { ...event(2), taken: { run: "owner", at: "now" } });
	appendEvent(slot, svc, { ...event(3), flag: "returned", crashes: 1 });
	parkEvent(slot, "wA", appendEvent(slot, svc, event(4)));
	appendQuiet(slot, "wA", { ...event(5), kind: "notice" });
	appendEvent(slot, svc, { ...event(6), again: true });
	const before = readQueue(slot, "wA"), held = readQueue(slot, "wA", true);
	assert.equal(purgeQueues(slot, Date.now() + KEEP_MS + 60_000), 0);
	assert.deepEqual(readQueue(slot, "wA"), before);
	assert.deepEqual(readQueue(slot, "wA", true), held);
});

test("B4R-F007: a reopened service numbers past the events still queued, with the count cached per process", () => {
	const slot = slotIn();
	appendEvent(slot, service(), event(1));
	appendEvent(slot, service(), event(2)); // a service record that starts again at 0
	assert.deepEqual(readQueue(slot, "wA").map((e) => e.seq), [0, 1]);
});

test("B5R-F001/F004: a legacy queue/parked keeps evidence; only old temp files age out; purgeAll removes parked, runs, notes and the rest", async () => {
	const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
	const { purgeAll } = await import("../src/server/towerstore.ts");
	const slot = slotIn();
	appendEvent(slot, service(), event(1));
	const base = join(slot.dir, "tower", "wA"), parked = join(base, "queue", "parked");
	mkdirSync(parked, { recursive: true });
	writeFileSync(join(parked, "old.json"), "{}");
	writeFileSync(join(parked, "new.json"), "{}");
	writeFileSync(join(parked, "old.json.42.01234567.tmp"), "partial");
	const old = new Date(Date.now() - KEEP_MS - 60_000);
	utimesSync(parked, old, old);
	utimesSync(join(parked, "old.json"), old, old);
	utimesSync(join(parked, "old.json.42.01234567.tmp"), old, old);
	assert.equal(purgeQueues(slot, Date.now()), 1);
	assert.deepEqual(readdirSync(parked).sort(), ["new.json", "old.json"]);
	mkdirSync(join(base, "runs"), { recursive: true });
	for (const f of ["runs/r1.json", "notes.jsonl", "expects.json", "timer.json", "seen.jsonl", "ally-routes.json", "ally-answers.json", "ally-opened.json"]) writeFileSync(join(base, f), "x");
	assert.ok(purgeAll(slot) >= 10);
	assert.deepEqual(readdirSync(base), []);
	assert.equal(existsSync(parked), false);
});

// The service's state folder (docs/specs/2026-11-04-head-tower.md, State: `ServiceRef.dir`): a workspace tower's is `tower/<workspace id>/`, the head's is `head/`, whatever the Herdr id of its workspace is.
// The store resolves a service's folder from its key once (`towerDir`), so every function that takes the workspace id (the queue, the records, the ledger, runs, notes, memory) reaches the head's folder by the id the head is bound to.
const head = (): ServiceRecord => ({ workspace: "w9", label: "Head tower", id: "sb-head", name: "head tower", pane: "w9:p1", tab: "w9:t1", created: "x", seq: 0, kind: "head" });
const modeOf = (path: string) => statSync(path).mode & 0o777;

test("a workspace tower's folder is tower/<id>/ until the id is bound to a folder, and the head's folder is head/ beside it, not inside it", () => {
	const slot = slotIn();
	assert.equal(towerDir(slot, "w9"), join(slot.dir, "tower", "w9"));
	assert.equal(headDir(slot), join(slot.dir, "head"));
	bindDir(slot, "w9", headDir(slot));
	assert.equal(towerDir(slot, "w9"), headDir(slot));
	assert.equal(towerDir(slot, "wA"), join(slot.dir, "tower", "wA"), "other ids are untouched");
	assert.equal(towerDir({ dir: join(slot.dir, "other") } as Slot, "w9"), join(slot.dir, "other", "tower", "w9"), "and so is another slot's");
	unbindDir(slot, "w9");
	assert.equal(towerDir(slot, "w9"), join(slot.dir, "tower", "w9"));
});

test("the queue, the service record, and the ledger of a bound id are written in head/ (mode 700, files 600), and the tower listing does not find them", () => {
	const slot = slotIn(), svc = head();
	bindDir(slot, "w9", headDir(slot));
	writeService(slot, svc);
	assert.equal(modeOf(headDir(slot)), 0o700);
	assert.equal(modeOf(join(headDir(slot), "service.json")), 0o600);
	assert.deepEqual(readService(slot, "w9"), svc);
	assert.equal(readService(slot, "w9")?.kind, "head");
	const written = appendEvent(slot, svc, event(1));
	assert.equal(modeOf(join(headDir(slot), "queue")), 0o700);
	assert.equal(modeOf(join(headDir(slot), "queue", readdirSync(join(headDir(slot), "queue"))[0]!)), 0o600);
	assert.deepEqual(readQueue(slot, "w9").map((e) => e.id), [written.id]);
	assert.equal(queueLength(slot, "w9"), 1);
	putLedger(slot, "w9", { key: "k", at: Date.now() } as never, Date.now());
	assert.equal(readLedger(slot, "w9", Date.now()).length, 1);
	assert.deepEqual(listServices(slot), [], "tower/ holds no head record");
	assert.equal(existsSync(join(slot.dir, "tower", "w9")), false);
});

test("purgeQueues and purgeAll reach head/ too: the queue survives a day and the flag off purges service.json and the queue, but not the conversation's files", () => {
	const slot = slotIn(), svc = head();
	bindDir(slot, "w9", headDir(slot));
	writeService(slot, svc);
	appendEvent(slot, svc, event(1));
	appendEvent(slot, svc, event(2));
	const dir = join(headDir(slot), "queue"), [first] = readdirSync(dir).sort();
	const old = new Date(Date.now() - KEEP_MS - 60_000);
	utimesSync(join(dir, first!), old, old);
	assert.equal(purgeQueues(slot, Date.now()), 0);
	assert.deepEqual(readQueue(slot, "w9").map((e) => e.seq), [0, 1]);
	for (const f of ["boss-session.json", "chapters.json", "asks.json", "memory.json"]) writeFileSync(join(headDir(slot), f), "{}");
	mkdirSync(join(headDir(slot), "runs"), { recursive: true });
	writeFileSync(join(headDir(slot), "runs", "r1.json"), "{}");
	assert.ok(purgeAll(slot) >= 3, "service.json, the queue's file, the run's record");
	assert.deepEqual(readdirSync(headDir(slot)).sort(), ["asks.json", "boss-session.json", "chapters.json", "memory.json"]);
});

// HH1-F004: a record is kept where its kind says, not where its key happens to be bound; the head's constant key reaches head/ with no head service standing.
test("HH1-F004: a `kind: head` record is written to head/ whatever its key is bound to, and a tower's record to tower/<id>/ even while the same id is bound to head/", () => {
	const slot = slotIn();
	writeService(slot, head());
	assert.equal(existsSync(join(headDir(slot), "service.json")), true, "unbound: still head/");
	assert.equal(existsSync(join(slot.dir, "tower", "w9")), false);
	bindDir(slot, "w9", headDir(slot));
	const tower = { ...service(), workspace: "w9", id: "sb-tower-w9" };
	writeService(slot, tower);
	assert.equal(existsSync(join(slot.dir, "tower", "w9", "service.json")), true, "the tower's record is in its own folder");
	assert.equal(readService(slot, "w9")?.kind, "head", "head/ keeps the head's record");
	assert.deepEqual(listServices(slot).map((r) => r.id), ["sb-tower-w9"]);
});

test("HH1-F004: listServices skips a `kind: head` record found in tower/<id>/, so a head record that landed there is not adopted as a second head", () => {
	const slot = slotIn();
	mkdirSync(join(slot.dir, "tower", "w9"), { recursive: true });
	writeFileSync(join(slot.dir, "tower", "w9", "service.json"), JSON.stringify(head()));
	writeService(slot, service());
	assert.deepEqual(listServices(slot).map((r) => r.id), ["sb-tower-wa"]);
});

test("HH1-F001: deleteService takes the record's kind: a tower's record is deleted from tower/<id>/ and the head's from head/, whatever the id is bound to", () => {
	const slot = slotIn();
	writeService(slot, head());
	const tower = { ...service(), workspace: "w9" };
	writeService(slot, tower);
	bindDir(slot, "w9", headDir(slot));
	deleteService(slot, "w9");
	assert.equal(existsSync(join(slot.dir, "tower", "w9", "service.json")), false, "the tower's record went");
	assert.equal(existsSync(join(headDir(slot), "service.json")), true, "the head's stays");
	deleteService(slot, "w9", "head");
	assert.equal(existsSync(join(headDir(slot), "service.json")), false);
});

test("HH1 (H3's way in): towerDir(HEAD_KEY) is head/ with nothing bound, and a bound Herdr id does not change it", () => {
	const slot = slotIn();
	assert.equal(towerDir(slot, HEAD_KEY), headDir(slot));
	bindDir(slot, "w9", join(slot.dir, "elsewhere"));
	assert.equal(towerDir(slot, HEAD_KEY), headDir(slot));
	appendEvent(slot, { ...head(), workspace: HEAD_KEY }, event(1));
	assert.equal(queueLength(slot, HEAD_KEY), 1);
	assert.equal(existsSync(join(headDir(slot), "queue")), true);
});

test("MIDRUN-F002 (I1, docs/specs/2026-11-29-tower-delivery.md): an unpark that cannot write leaves the event parked; it is never removed before its new row is written", () => {
	const slot = slotIn(), svc = service(), written = appendEvent(slot, svc, event(1));
	parkEvent(slot, "wA", { ...written, crashes: 2, flag: "returned" });
	assert.deepEqual(readQueue(slot, "wA").map((e) => e.id), []);
	assert.deepEqual(readQueue(slot, "wA", true).map((e) => e.id), [written.id]);
	const queue = join(towerDir(slot, "wA"), "queue");
	chmodSync(queue, 0o500); // the write of the unparked row fails, as a crash before its rename would leave it
	try {
		assert.throws(() => unparkEvent(slot, "wA", readQueue(slot, "wA", true)[0]!));
	} finally {
		chmodSync(queue, 0o700);
	}
	assert.deepEqual([...readQueue(slot, "wA"), ...readQueue(slot, "wA", true)].map((e) => e.id), [written.id], "the event is still there, parked");
	unparkEvent(slot, "wA", readQueue(slot, "wA", true)[0]!);
	assert.deepEqual(readQueue(slot, "wA").map((e) => [e.id, e.crashes]), [[written.id, undefined]]);
	assert.deepEqual(readQueue(slot, "wA", true), []);
});

test("MIDRUN-F002 (I1): a row an earlier build parked in queue/parked/ is read as parked, and the same id in queue/ wins over it", () => {
	const slot = slotIn(), svc = service(), written = appendEvent(slot, svc, event(1));
	const parked = join(towerDir(slot, "wA"), "queue", "parked");
	mkdirSync(parked, { recursive: true });
	const other = { ...written, id: "f".repeat(16), seq: 7, text: "parked by 0.119" };
	writeFileSync(join(parked, `${String(other.seq).padStart(10, "0")}-${other.id}.json`), JSON.stringify(other));
	writeFileSync(join(parked, `${String(written.seq).padStart(10, "0")}-${written.id}.json`), JSON.stringify(written));
	assert.deepEqual(readQueue(slot, "wA").map((e) => e.id), [written.id], "a crash mid-unpark left both: the queued row wins");
	assert.deepEqual(readQueue(slot, "wA", true).map((e) => e.id), [other.id]);
	unparkEvent(slot, "wA", readQueue(slot, "wA", true)[0]!);
	assert.deepEqual(readQueue(slot, "wA").map((e) => e.id).sort(), [other.id, written.id].sort());
	assert.deepEqual(readdirSync(parked).filter((n) => n.includes(other.id)), [], "the old file goes after the new row is written");
	removeEvent(slot, "wA", written);
	assert.deepEqual([...readQueue(slot, "wA"), ...readQueue(slot, "wA", true)].map((e) => e.id), [other.id], "the hidden old copy goes with its row, and does not come back as parked");
});

test("MIDRUN6-F011b: the cap drops neither a row a run holds nor one Deliver again put back: Deliver again on a full queue, then a new event, leave both", () => {
	const slot = slotIn(), svc = service();
	const held = appendEvent(slot, svc, event(0), 2);
	updateEvent(slot, "wA", { ...held, taken: { run: "r1", at: new Date().toISOString() } });
	parkEvent(slot, "wA", appendEvent(slot, svc, event(1), 2));
	appendEvent(slot, svc, event(2), 2);
	assert.throws(() => unparkEvent(slot, "wA", readQueue(slot, "wA", true)[0]!, 2), /full/);
	assert.deepEqual(readQueue(slot, "wA").map((e) => e.seq), [0, 2]);
	removeEvent(slot, "wA", readQueue(slot, "wA")[1]!);
	unparkEvent(slot, "wA", readQueue(slot, "wA", true)[0]!, 2);
	assert.throws(() => appendEvent(slot, svc, event(3), 2), /full/);
	assert.deepEqual(readQueue(slot, "wA").map((e) => e.seq), [0, 1]);
});

test("MIDRUN5-F011: Deliver again refuses a full waiting queue and leaves every park intact", () => {
	const slot = slotIn(), svc = service();
	for (const e of [appendEvent(slot, svc, event(0), 2), appendEvent(slot, svc, event(1), 2)]) parkEvent(slot, "wA", e);
	for (let n = 2; n < 4; n++) appendEvent(slot, svc, event(n), 2);
	assert.deepEqual(readQueue(slot, "wA").map((e) => e.seq), [2, 3]);
	assert.throws(() => unparkEvent(slot, "wA", readQueue(slot, "wA", true)[0]!, 2), /full/);
	assert.deepEqual(readQueue(slot, "wA").map((e) => e.seq), [2, 3]);
	assert.deepEqual(readQueue(slot, "wA", true).map((e) => e.seq), [0, 1]);
	assert.equal(queueLength(slot, "wA"), 2);
});

test("MIDRUN4-F011: parked rows do not cost waiting places, but neither park nor quiet appends can grow without a bound", () => {
	const slot = slotIn(), svc = service();
	for (let n = 0; n < 10; n++) appendEvent(slot, svc, event(n), 10);
	for (const e of readQueue(slot, "wA").slice(0, 2)) parkEvent(slot, "wA", e);
	for (let n = 10; n < 12; n++) appendEvent(slot, svc, event(n), 10);
	assert.deepEqual(readQueue(slot, "wA", true).map((e) => e.seq), [0, 1]);
	assert.equal(queueLength(slot, "wA"), 10);
	assert.throws(() => appendQuiet(slot, "wA", { ...event(12), kind: "notice" }, 10), /full/);
	for (const e of readQueue(slot, "wA")) parkEvent(slot, "wA", e);
	for (let n = 12; n < 20; n++) parkEvent(slot, "wA", appendEvent(slot, svc, event(n), 10));
	assert.throws(() => appendEvent(slot, svc, event(20), 10), /full/);
	assert.equal(readQueue(slot, "wA", true).length, 20);
});
