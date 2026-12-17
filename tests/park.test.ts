import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createParking, type Parked, parkText, UNPARK_MESSAGE, UNPARK_TYPE } from "../src/park.ts";
import { type CancelResult, type HostChild, markParked, PARKED_NOTE, parkedResult } from "../src/host/park.ts";
import { simpleApi } from "../src/host/surface.ts";
import { allText, runPark } from "../src/bosspark.ts";
import { createHub } from "../src/dialogs.ts";
import { REGISTER } from "../src/bridgewire.ts";
import type { Dialogs } from "../src/bridge.ts";
import { canonical } from "../src/history.ts";
import type { Net, Ref } from "../src/net.ts";
import { parkAll, type MainPark } from "../src/server/parkall.ts";
import { run } from "../src/server/cli.ts";
import { writeRecord } from "../src/server/record.ts";
import { endpointFor, listenControl, newSecret, type Request } from "../src/server/socket.ts";
import { ServerWorld } from "./server-world.ts";

// `/boss park` and `/boss unpark` (docs/how-it-works.md#park-and-unpark): a park writes its record before it cancels, through the host's cancel; the cancelled result says parked and
// wakes nobody; an unpark asks the main's model to resume each child with its session file and its name and the fixed message, and an entry leaves the record once its resume starts.

const scratch = mkdtempSync(join(tmpdir(), "psb-park-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;

/** A child's session file, with the header pi writes (its folder). */
function childFile(cwd = scratch) {
	const path = join(scratch, `2026-12-01T00-00-0${++n}_child${n}.jsonl`);
	writeFileSync(path, `${JSON.stringify({ type: "session", id: `child${n}`, cwd })}\n`);
	return path;
}
/** A main with a session file, a todo list on its branch, the parking module, and a host whose children and cancels the test sets. */
function main({ tasks = [] as Record<string, unknown>[] } = {}) {
	const dir = join(scratch, `main${++n}`), id = "0a1b2c3d-1111-2222-3333-444455556666";
	mkdirSync(dir, { recursive: true });
	const handlers = new Map<string, ((e: unknown, ctx: unknown) => unknown)[]>(), sent: { message: { customType: string; content: string; details?: unknown }; options: unknown }[] = [], told: { text: string; level?: string }[] = [];
	const branch: unknown[] = tasks.length ? [{ type: "custom", customType: "todo/v1", data: { v: 1, tasks, nextId: tasks.length + 1 } }] : [];
	const session = { getSessionFile: () => join(dir, `2026-12-01T00-00-00_${id}.jsonl`), getSessionId: () => id, getBranch: () => branch };
	const pi = { on: (e: string, h: (e: unknown, ctx: unknown) => unknown) => void handlers.set(e, [...(handlers.get(e) ?? []), h]), sendMessage: (message: never, options: unknown) => void sent.push({ message, options }) } as unknown as ExtensionAPI;
	const w = { controls: true, worktree: async (cwd: string) => cwd, kids: [] as HostChild[], cancels: [] as string[], answer: (_id: string): CancelResult => ({ details: { status: "confirmed" } }), seenRecord: [] as Parked[][] };
	const record = () => join(dir, "artifacts", id, "straw-boss-park.json");
	const parked = (): Parked[] => (existsSync(record()) ? JSON.parse(readFileSync(record(), "utf8")).parked : []);
	const parking = createParking(pi, {
		controls: (source) => source === session && w.controls,
		children: () => w.kids,
		cancel: (run) => (w.cancels.push(run), w.seenRecord.push(parked()), Promise.resolve(w.answer(run))), // not async: an answer that throws, throws at once, as hostCancel did (F001)
		worktree: (cwd) => w.worktree(cwd),
		now: () => Date.parse("2026-12-01T05:00:00Z"),
		tell: (text, level) => void told.push({ text, level }),
	});
	for (const h of handlers.get("session_start") ?? []) h({ type: "session_start" }, { sessionManager: session });
	const resumed = (sessionPath: string, details: Record<string, unknown>, isError = false) => { for (const h of handlers.get("tool_result") ?? []) h({ toolName: "subagent_resume", toolCallId: "c", input: { sessionPath }, details, isError, content: [] }, {}); };
	const shutdown = () => { for (const h of handlers.get("session_shutdown") ?? []) h({ reason: "new" }, { sessionManager: session }); };
	return { parking, w, sent, told, session, record, parked, resumed, branch, shutdown };
}

test("park loses control while resolving a worktree: no stale record, mark or cancel", async () => {
	const m = main(), id = "old-park", file = childFile();
	m.w.kids = [{ id, name: "worker", sessionFile: file }];
	m.w.worktree = async (cwd) => { m.shutdown(); return cwd; };
	const result = await m.parking.park();
	assert.deepEqual(m.w.cancels, []);
	assert.equal(existsSync(m.record()), false);
	assert.equal(parkedResult({ customType: "subagent_result", details: { id, error: "cancelled" } }), undefined);
	assert.match(result.failed.join(), /control/);
});

test("park checks ownership again before writing and reports pending work before git answers", async () => {
	const m = main();
	m.w.kids = [{ id: "freeze-park", name: "worker", sessionFile: childFile() }];
	m.w.worktree = async (cwd) => { m.w.controls = false; return cwd; };
	const pending = m.parking.park();
	assert.equal(m.parking.busy(), true);
	assert.match((await pending).failed.join(), /control/);
	assert.equal(m.parking.busy(), false);
	assert.deepEqual(m.w.cancels, []);
	assert.equal(existsSync(m.record()), false);
});

test("a shutdown during cancellation still settles the original park record and reports the actual outcomes", async () => {
	const m = main();
	m.w.kids = ["done", "bad", "ok"].map(name => ({ id: `late-${name}`, name, sessionFile: childFile() }));
	const successor = join(scratch, "next_park-successor.jsonl");
	m.w.answer = id => {
		if (id === "late-done") return { details: { status: "already-terminal" } };
		if (id === "late-bad") return { details: { error: "not cancelled" } };
		m.shutdown();
		m.session.getSessionFile = () => successor;
		return { details: { status: "confirmed" } };
	};
	const r = await m.parking.park();
	assert.deepEqual([r.count, r.names, r.failed, r.skipped], [1, ["ok"], ["bad (not cancelled)"], ["done (it had already finished)"]]);
	assert.deepEqual(m.parked().map(e => [e.name, !!e.finished]), [["done", true], ["ok", false]]);
	assert.equal(existsSync(join(scratch, "artifacts", "park-successor", "straw-boss-park.json")), false);
	for (const id of ["late-done", "late-bad"]) assert.equal(parkedResult({ customType: "subagent_result", details: { id, error: "cancelled" } }), undefined);
});

test("a queued unpark cannot send a resume after shutdown or alter the original record", async () => {
	const m = main();
	m.w.kids = [{ id: "old-resume", name: "worker", sessionFile: childFile() }];
	await m.parking.park();
	assert.equal(m.parking.busy(), true, "parked work belongs to the old session");
	const original = m.parked();
	m.w.kids = [];
	const pending = m.parking.unpark();
	m.shutdown();
	const result = await pending;
	assert.equal(m.sent.length, 0);
	assert.deepEqual(m.parked(), original);
	assert.match(result.failed.join(), /control/);
});

test("park writes the record first, then cancels each child through the host's cancel; the worktree and the todo are in the record", async () => {
	const file = childFile("/work/feat-x");
	const m = main({ tasks: [{ id: 3, uid: "t_aaaaaaaaaa", subject: "build it", status: "in_progress", owner: "builder", metadata: { herdr: { name: "builder", id: "run-1", runs: [{ name: "builder", id: "run-1", session: file }] } } }] });
	m.w.kids = [{ id: "run-1", name: "builder", sessionFile: file, agent: "worker" }];
	const r = await m.parking.park();
	assert.deepEqual(m.w.cancels, ["run-1"]);
	assert.equal(m.w.seenRecord[0]!.length, 1, "the record was on disk before the cancel");
	assert.deepEqual(m.parked(), [{ id: "run-1", name: "builder", session: file, cwd: "/work/feat-x", worktree: "/work/feat-x", agent: "worker", item: "t_aaaaaaaaaa", at: "2026-12-01T05:00:00.000Z" }]);
	assert.deepEqual([r.count, r.names, r.failed], [1, ["builder"], []]);
	assert.match(parkText(r), /^Parked 1 subagent of this main: builder\. Their worktrees, checkouts and commits stay/);
});

test("park with no child says so, and writes nothing", async () => {
	const m = main();
	const r = await m.parking.park();
	assert.equal(parkText(r), "No subagent of this main runs: nothing to park.");
	assert.equal(existsSync(m.record()), false);
	const told: string[] = [];
	assert.equal(await runPark("park", { parking: m.parking, session: m.session, tell: (t) => void told.push(t) }), true);
	assert.deepEqual(told, ["No subagent of this main runs: nothing to park."]);
	assert.equal(await runPark("parking lot", { parking: m.parking, tell: () => {} }), false, "another line is no park");
});

test("unpark asks the model to resume each parked child with its session file, its name, its todo and the fixed message; a started resume clears it", async () => {
	const a = childFile(), b = childFile();
	const m = main();
	m.w.kids = [{ id: "run-a", name: "alpha", sessionFile: a }, { id: "run-b", name: "beta", sessionFile: b, interactive: true }];
	await m.parking.park();
	m.w.kids = [];
	const r = await m.parking.unpark();
	assert.deepEqual([r.count, r.names], [2, ["alpha", "beta"]]);
	assert.equal(m.sent.length, 1);
	const { message, options } = m.sent[0]!;
	assert.equal(message.customType, UNPARK_TYPE);
	assert.deepEqual(options, { triggerTurn: true, deliverAs: "steer" });
	const calls = message.content.split("\n").filter((l) => l.startsWith("- ")).map((l) => JSON.parse(l.slice(2)));
	assert.deepEqual(calls, [{ sessionPath: a, name: "alpha", message: UNPARK_MESSAGE }, { sessionPath: b, name: "beta", message: UNPARK_MESSAGE, autoExit: false }]);
	assert.match(UNPARK_MESSAGE, /parked by the boss to relieve machine load.*monitors and loops did not survive the park/);
	m.resumed(a, { id: "run-a2", name: "alpha", sessionPath: a, status: "started" });
	assert.deepEqual(m.parked().map((e) => e.name), ["beta"], "alpha left the record as its resume started");
	m.resumed(b, { error: "session not found" });
	assert.deepEqual(m.parked().map((e) => e.name), ["beta"], "a failed resume stays parked");
	assert.match(m.told.at(-1)!.text, /beta was not resumed \(session not found\); it stays parked/);
	m.resumed(b, { id: "run-b2", name: "beta", sessionPath: b, status: "started" });
	assert.equal(existsSync(m.record()), false, "the record is gone with its last entry");
	assert.match(parkText(await m.parking.unpark()), /^Nothing is parked in this main\.$/);
});

test("neither park nor unpark writes the todo, and the resume names the bound session file, the owner's name and the todo's item (what pi-todo-ledger binds a resume by; its rule is modelled here, not run)", async () => {
	const file = childFile("/wt/feat-park");
	const bound = { repo: "/repo/.git", ref: "feat/park", worktree: "/wt/feat-park", start: "5f0c2a9e41b7d3c8a6e2f1b0c9d8e7f6a5b4c3d2" };
	const task = { id: 7, uid: "t_bbbbbbbbbb", subject: "park", status: "in_progress", owner: "park-build", metadata: { boundBranch: bound, herdr: { name: "park-build", id: "run-7", runs: [{ name: "park-build", id: "run-7", session: file, agent: "worker" }] } } };
	const m = main({ tasks: [task] });
	const before = structuredClone(task);
	m.w.kids = [{ id: "run-7", name: "park-build", sessionFile: file, agent: "worker" }];
	await m.parking.park();
	m.w.kids = [];
	await m.parking.unpark();
	assert.deepEqual(task, before, "neither step writes the todo");
	const call = JSON.parse(m.sent[0]!.message.content.split("\n").find((l) => l.startsWith("- "))!.slice(2));
	// pi-todo-ledger's rule for a successful resume (CONTRACT.md, Herdr launch identity and Branch binding): the one open task whose runs hold the session path gets the new run, its owner
	// becomes the run's name, and a resume keeps the branch binding.
	const ledgerResume = (t: typeof task, d: { id: string; name: string; sessionPath: string }) => {
		const hits = [t].filter((x) => x.status !== "deleted" && x.metadata.herdr.runs.some((r) => r.session === d.sessionPath));
		return hits.length === 1 ? { ...t, owner: d.name, metadata: { ...t.metadata, herdr: { ...t.metadata.herdr, id: d.id, runs: [...t.metadata.herdr.runs, { name: d.name, id: d.id, session: d.sessionPath }] } } } : t;
	};
	const after = ledgerResume(task, { id: "run-8", name: call.name, sessionPath: call.sessionPath });
	assert.equal(after.metadata.herdr.runs.length, 2, "the ledger binds the resumed run to the same todo");
	assert.equal(after.owner, before.owner);
	assert.deepEqual(after.metadata.boundBranch, before.metadata.boundBranch);
	assert.equal(call.item, "t_bbbbbbbbbb", "the resume carries the todo for its checks");
});

test("partial failures: a cancel that fails is listed and left out of the record; one already finished is skipped at unpark; a session file gone stays parked", async () => {
	const ok = childFile(), bad = childFile(), done = childFile(), gone = childFile();
	const m = main();
	m.w.kids = [{ id: "ok", name: "ok", sessionFile: ok }, { id: "bad", name: "bad", sessionFile: bad }, { id: "done", name: "done", sessionFile: done }, { id: "gone", name: "gone", sessionFile: gone }];
	m.w.answer = (id) => (id === "bad" ? { details: { error: "Subagent \"bad\" has no live owner in this session; nothing was cancelled." } } : id === "done" ? { details: { status: "already-terminal" } } : { details: { status: "confirmed" } });
	const p = await m.parking.park();
	assert.deepEqual([p.count, p.names, p.skipped, p.failed.length], [2, ["ok", "gone"], ["done (it had already finished)"], 1]);
	assert.match(p.failed[0]!, /^bad \(Subagent "bad" has no live owner/);
	assert.deepEqual(m.parked().map((e) => e.id), ["ok", "done", "gone"], "the failed cancel is not parked: it may still run");
	rmSync(gone);
	m.w.kids = [];
	const u = await m.parking.unpark();
	assert.deepEqual([u.count, u.names, u.skipped], [1, ["ok"], ["done (it had already finished)"]]);
	assert.match(u.failed[0]!, /^gone \(its session file .* is gone\)$/);
	assert.deepEqual(m.parked().map((e) => e.id), ["ok", "gone"], "the finished one leaves, the failed one stays");
	assert.match(parkText(u), /Skipped: done \(it had already finished\)\. Kept parked: gone/);
});

test("a parked run's cancelled result says parked by the boss and starts no turn; another cancel goes out as Maestro sent it", () => {
	const sent: { message: { content: unknown; details: Record<string, unknown> }; options: unknown }[] = [];
	const pi = { registerTool() {}, registerCommand() {}, on() {}, sendMessage: (message: never, options: unknown) => void sent.push({ message, options }), events: { emit() {}, on: () => () => {} } };
	const api = simpleApi(pi as never, { persistentRole: () => false });
	markParked(["run-p"]);
	const cancelled = (id: string) => api.sendMessage({ customType: "subagent_result", content: "Sub-agent was cancelled by the parent", display: true, details: { id, name: "builder", error: "cancelled", cancellation: {}, sessionFile: "/s/b.jsonl" } } as never, { triggerTurn: true, deliverAs: "steer" });
	cancelled("run-p");
	assert.deepEqual(sent[0]!.options, { triggerTurn: false });
	assert.match(JSON.stringify(sent[0]!.message.content), new RegExp(PARKED_NOTE.replace(/\./g, "\\.")));
	assert.match(JSON.stringify(sent[0]!.message.content), /did not fail.*Do not report it, or the todos it blocks, as failed or cancelled/);
	assert.equal(sent[0]!.message.details.parked, true);
	cancelled("run-p");
	cancelled("run-q");
	assert.deepEqual(sent.slice(1).map((s) => [s.message.content, s.options]), [["Sub-agent was cancelled by the parent", { triggerTurn: true, deliverAs: "steer" }], ["Sub-agent was cancelled by the parent", { triggerTurn: true, deliverAs: "steer" }]], "a run is reworded once, and an unparked cancel is Maestro's");
});

test("F003: park's last write keeps what a resume did meanwhile, and the report says a child launched during the park is not covered", async () => {
	const a = childFile(), b = childFile();
	const m = main();
	m.w.kids = [{ id: "run-a", name: "alpha", sessionFile: a }];
	await m.parking.park();
	m.w.kids = [{ id: "run-b", name: "beta", sessionFile: b }];
	m.w.answer = () => (m.resumed(a, { id: "run-a2", name: "alpha", sessionPath: a, status: "started" }), { details: { status: "confirmed" } });
	const r = await m.parking.park();
	assert.deepEqual(m.parked().map((e) => e.id), ["run-b"], "alpha's resume during the park is kept");
	assert.match(parkText(r), /A subagent launched while the park ran is not parked\./);
});

test("F004: a parked run whose cancel was unconfirmed and that then ends by itself is marked finished, and unpark does not resume it", async () => {
	const file = childFile();
	const m = main();
	m.w.kids = [{ id: "run-u", name: "slow", sessionFile: file }];
	m.w.answer = () => ({ details: { status: "unconfirmed", error: "pane still open" } });
	await m.parking.park();
	assert.deepEqual(m.parked().map((e) => [e.id, e.finished]), [["run-u", undefined]]);
	const sent: unknown[] = [];
	const api = simpleApi({ registerTool() {}, registerCommand() {}, on() {}, sendMessage: (msg: unknown, options: unknown) => void sent.push([msg, options]), events: { emit() {}, on: () => () => {} } } as never, { persistentRole: () => false });
	api.sendMessage({ customType: "subagent_result", content: "done", display: true, details: { id: "run-u", name: "slow", exitCode: 0, sessionFile: file } } as never, { triggerTurn: true, deliverAs: "steer" });
	assert.deepEqual(sent, [[{ customType: "subagent_result", content: "done", display: true, details: { id: "run-u", name: "slow", exitCode: 0, sessionFile: file } }, { triggerTurn: true, deliverAs: "steer" }]], "its own result goes out as Maestro sent it");
	assert.deepEqual(m.parked().map((e) => [e.id, e.finished]), [["run-u", true]]);
	assert.equal(parkedResult({ customType: "subagent_result", details: { id: "run-u", error: "cancelled" } }), undefined, "and it is no longer marked");
	m.w.kids = [];
	const u = await m.parking.unpark();
	assert.deepEqual([u.count, u.skipped], [0, ["slow (it had already finished)"]]);
	assert.equal(m.sent.length, 0, "nothing asks the model to resume it");
});

test("F001: a cancel that throws at once (no host in this pi) is not parked: no entry, no mark", async () => {
	const file = childFile();
	const m = main();
	m.w.kids = [{ id: "run-x", name: "x", sessionFile: file }];
	m.w.answer = () => { throw new Error("sb's subagent host is not active in this pi, so it has no subagent to cancel"); };
	const r = await m.parking.park();
	assert.deepEqual([r.count, r.failed], [0, ["x (sb's subagent host is not active in this pi, so it has no subagent to cancel)"]]);
	assert.match(parkText(r), /^Nothing was parked\. Not parked: x \(sb's subagent host is not active/);
	assert.deepEqual(m.parked(), []);
	assert.equal(parkedResult({ customType: "subagent_result", details: { id: "run-x", error: "cancelled" } }), undefined, "the run is not marked");
});

test("/boss park all lists each main: what it did, an older one skipped, one that did not answer", () => {
	const text = allText("park", [
		{ name: "main · api", base: "Alpha", key: "A", result: { count: 2, names: ["w1", "w2"], skipped: [], failed: [] } },
		{ name: "main · web", base: "Beta", key: "B", result: { count: 0, names: [], skipped: [], failed: ["r (no owner)"] } },
		{ name: "main · old", base: "Beta", key: "C", skipped: "older" },
		{ name: "main · slow", base: "Beta", key: "D", error: "no answer in time" },
	]);
	assert.equal(text, ["Park on every main:", "  main · api (in Alpha): parked 2 (w1, w2).", "  main · web (in Beta): parked 0; failed r (no owner).", "  main · old (in Beta): skipped, its pi-straw-boss is older than the park.", "  main · slow (in Beta): failed, no answer in time."].join("\n"));
});

test("the CLI asks the running server once, reports each main, and never starts a missing server", async (t) => {
	const world = new ServerWorld();
	t.after(() => world.close());
	const cli = async (...args: string[]) => {
		let stdout = "", stderr = "";
		const code = await run(args, { env: world.env, ctx: world.ctx(), out: (s) => { stdout += s; }, err: (s) => { stderr += s; } });
		return { code, stdout, stderr };
	};
	for (const op of ["park", "unpark"]) {
		const usage = await cli(op);
		assert.equal(usage.code, 2);
		assert.match(usage.stderr, new RegExp(`cli.mjs ${op} --all`));
	}
	const down = await cli("park", "--all");
	assert.equal(down.code, 1);
	assert.match(down.stderr, /sb server.*not running/i);
	assert.deepEqual(world.spawned, []);
	const mains: MainPark[] = [{ name: "api", base: "Desk", key: "A", result: { count: 1, names: ["builder"], skipped: ["done"], failed: ["missing file"] } }, { name: "old", base: "Desk", key: "B", skipped: "older" }];
	const seen: Request[] = [], secret = newSecret();
	mkdirSync(world.slot.dir, { recursive: true });
	const socket = endpointFor(world.slot), pid = 7;
	let refused = false;
	const control = await listenControl({ endpoint: socket, secret, hello: () => ({ pid, ready: true }), handle: (r) => (seen.push(r), refused ? { ok: false, error: "unknown command park-all" } : { ok: true, mains }) });
	t.after(() => control.close());
	world.live.add(pid);
	writeRecord(world.slot, { pid, socket, secret, version: "0.139.3", herdr: world.slot.herdr, mode: "detached", desk: false, intercom: { transport: "default" }, log: "/l", intercomId: "sb-server-test" });
	assert.deepEqual(await cli("park", "--all"), { code: 0, stdout: `${allText("park", mains)}\n`, stderr: "" });
	mains.push({ name: "slow", base: "Desk", key: "C", error: "no answer in time" });
	const partial = await cli("unpark", "--json", "--all");
	assert.equal(partial.code, 1);
	assert.deepEqual(JSON.parse(partial.stdout).mains, mains);
	refused = true;
	const rejection = await cli("park", "--all", "--json");
	assert.equal(rejection.code, 1);
	assert.match(JSON.parse(rejection.stderr).error, /unknown command park-all/);
	assert.deepEqual(seen, [{ cmd: "park-all", op: "park" }, { cmd: "park-all", op: "unpark" }, { cmd: "park-all", op: "park" }]);
});

test("park all goes through the server's hub to every main's bridge: two mains park, an older main is skipped, a member is not asked", async () => {
	const published: { to: string; type: string; reqId: string; op: string }[] = [];
	let channel: { onReady(c: unknown): void } | undefined;
	const events = { emit: (ch: string, r: never) => void (ch === REGISTER && ((channel = r), (r as { onReady(c: unknown): void }).onReady({ snapshot: () => ({ connected: true, owner: { sessionId: "G", epoch: "e1" } }), publish: (payload: never) => void published.push(payload) }))), on: () => () => {} };
	const none = { deliver() {}, sync() {}, probe: () => ({ editor: "empty" as const }), commands: () => [], close: () => ({ accepted: true }), closeCheck: () => undefined, pull: async () => ({ reason: "no_editor" as const }), form() {} };
	const hub = createHub({ events } as unknown as ExtensionAPI, "G", none);
	hub.track(); // the sb server's hub: tracking with no page
	assert.ok(channel);
	const units = [["A", "main · api", "main"], ["B", "main · web", "main"], ["C", "main · old", "main"], ["M", "member", "member"]] as const;
	const files = Object.fromEntries(units.map(([k]) => [k, canonical(childFile())!]));
	const refs = new Map<string, Ref>(units.map(([k, name, role], i) => [k, { key: k, base: "wA", name, role, file: files[k], pane: `wA:p${i + 1}` }]));
	const sessions = units.map(([k], i) => ({ id: `S${k}`, herdrLocation: { status: "current" as const, paneId: `wA:p${i + 1}` } }));
	for (const [k] of units) hub.receive(`S${k}`, { version: 1, type: "dialogs", bridgeId: `B${k}`, pane: "ignored", file: files[k]!, dialogs: [], closed: [], ...(k === "C" ? {} : { can: ["park"] }) } as Dialogs);
	const net: Net = { bases: [{ id: "wA", label: "Alpha", mark: "working", tower: null, outposts: [], outside: [], tabs: [{ id: "wA:t1", label: "work", units: units.map(([k, name, role]) => ({ id: k, key: k, control: true, name, role, mark: "working" as const, subs: [] })) }] }] };
	const answering = parkAll("park", { read: async () => (hub.relayed(sessions, refs), net), hub });
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(published.filter((p) => p.type !== "sync").map((p) => [p.to, p.type, p.op]).sort(), [["BA", "park", "park"], ["BB", "park", "park"]], "the two mains that answer a park, and nobody else");
	for (const p of published.filter((x) => x.type === "park")) hub.receive(`S${p.to.slice(1)}`, { version: 1, type: "park-result", bridgeId: p.to, reqId: p.reqId, count: 1, names: [`w-${p.to}`], skipped: [], failed: [] });
	const mains = await answering;
	assert.deepEqual(mains.map((m) => [m.key, m.result?.count ?? m.skipped]), [["A", 1], ["B", 1], ["C", "older"]]);
	assert.match(allText("park", mains), /main · api \(in Alpha\): parked 1 \(w-BA\)\.\n.*main · web \(in Alpha\): parked 1 \(w-BB\)\.\n.*main · old \(in Alpha\): skipped, its pi-straw-boss is older than the park\./s);
});
