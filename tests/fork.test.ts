import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { type Agent, bare, World } from "./fakes.ts";
import { attachLedger, type Ledger, type Task } from "./ledger-fake.ts";
import { repos } from "./topic-fixture.ts";
import { lineEntries } from "../src/boardline.ts";
import { owedOf } from "../src/owed.ts";
import { sortCall } from "../src/server/towergate.ts";
import { readTopic, topicsDir } from "../src/topic.ts";
import { createFork, readFork } from "../src/fork.ts";
import { opener } from "../src/opener.ts";

// boss_fork (docs/specs/2026-11-30-boss-fork.md; the boss, 2026-11-30: 「fork ，可以把自己的一部分工作從現在的 topic 拉出，交給一個獨立的 main agent 處理 … 伴隨移動自己部分 todos 過去（已經派工的 todo 必須等結束）」):
// a main moves named todos to a session id sb reserves, the tower opens the main under that id with the topic it records, and that main imports them. pi-todo-ledger is the fake of ledger-fake.ts, by its contract.

let world = new World();
afterEach(async () => {
	await world.stopAll();
	world = new World();
});
const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text).join("");
const forks = () => join(world.stateDir, "forks");
const record = (id: string) => JSON.parse(readFileSync(join(forks(), `${id}.json`), "utf8")) as Record<string, unknown> & { step: string; movePath?: string; imported?: { ids: { from: number; to: number }[] } };
const branch = (a: Agent) => [...a.entries.map((e) => ({ type: "custom", customType: e.customType, data: e.data })), ...a.transcript];
const TOPIC = { name: "boss fork", scope: "the fork code and its tests" };
const REGISTRY = Symbol.for("pi-subagents/runtime");
/** The items of a session's board line, written at its turn's end. */
const board = async (a: Agent) => (await a.fire("turn_end"), lineEntries(join(world.stateDir, "board")).find((e) => e.session === a.id)?.items?.map((i) => i.t));

/**
 * A world with its tower and a main whose list is pi-todo-ledger's, in a checkout of pi-straw-boss; a pi the tower opens joins under the id it was started with (`--session-id`), with a ledger of its own.
 * The main holds #1 «spec», #2 «fork code», #3 «fork tests» (blocked by #2).
 */
async function setup(o: { name?: string; now?: () => number } = {}) {
	const r = repos(), moves = mkdtempSync(join(tmpdir(), "sb-fork-moves-")), ledgers = new Map<string, Ledger>();
	world.herdr.onAgentStart = (pane, args) => {
		const at = args.indexOf("--session-id"), id = at >= 0 ? args[at + 1]! : `opened-${pane.pane_id.replace(/:/g, "-")}`;
		const a = world.agent({ id, name: `main · ${pane.workspace_id}`, pane: pane.pane_id, env: { STRAW_BOSS_ROLE: pane.env?.find((e) => e.startsWith("STRAW_BOSS_ROLE="))?.slice(16) ?? "" } });
		a.cwd = r.sb;
		ledgers.set(id, attachLedger(a, moves));
		void a.start();
	};
	const tower = world.tower("tower-wA", "wA:t7", "wA:p7");
	await tower.start();
	const m = world.agent({ id: "main-1", name: o.name ?? "sb work", pane: "wA:p1", tab: "wA:t1", ...(o.now && { deps: { now: o.now } }) });
	m.cwd = r.sb;
	const ledger = attachLedger(m, moves);
	await m.start();
	await m.promote();
	await m.run();
	const made = await m.call("todo", { action: "create", tasks: [{ subject: "spec", anchor: "npm run check" }, { subject: "fork code", anchor: "npm test" }, { subject: "fork tests", blockedBy: [2] }] });
	assert.equal(made.isError, false, textOf(made.result));
	return { r, tower, m, ledger, ledgers, moves };
}
const request = (to: string) => world.broker.delivered.filter((d) => d.to === to && /why=fork /.test(d.message)).map((d) => d.message);
const uids = (l: Ledger, ...ids: number[]) => ids.map((id) => l.state.tasks.find((t) => t.id === id)!.uid);

test("a fork moves todos, the tower opens their main under the reserved id with the topic it records, and the new main imports them with ids remapped and uids kept", async () => {
	const { tower, m, ledger, ledgers } = await setup();
	const kept = uids(ledger, 2, 3);
	await m.fire("input", { source: "rpc", text: "verify" }); await m.fire("before_agent_start", { messageType: "user", prompt: "verify", systemPromptOptions: { sections: {} } });
	assert.equal((await m.call("todo", { action: "update", id: 2, metadata: { priority: "urgent", ticket: "api-1" } })).isError, false);
	await m.fire("agent_settled");
	const forked = await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "the fork work is its own package" });
	const id = (forked.details as { id: string }).id;
	assert.match(textOf(forked), /^Moved #2, #3 to fork [0-9a-f]{8}/);
	assert.deepEqual(ledger.state.tasks.map((t) => [t.id, t.status, t.moved?.to]), [[1, "pending", undefined], [2, "deleted", id], [3, "deleted", id]], "the source keeps tombstones");
	assert.equal(record(id).step, "asked");
	assert.deepEqual(await board(m), ["spec"], "the source's board no longer shows the moved todos");
	const [asked] = request("tower-wA");
	assert.ok(asked, "the tower got the fork request");
	assert.match(asked!, new RegExp(`why=fork fork=${id}`));
	assert.match(bare(asked!), /boss_open_main \{"fork":"[^"]+","sender":"main-1"/);
	// The tower's gate judges a fork's calls by its record and the broker's sender, never by the header alone (fork-review-F006).
	const gate = (expects: boolean) => ({ opened: () => true, expects: () => expects, fork: (f: string) => readFork(forks(), f) });
	assert.deepEqual(sortCall(asked!, "main-1", gate(false)), { book: false }, "the request of the fork's source wakes a run");
	for (const [text, from] of [[asked!, "intruder"], [asked!.replace(new RegExp(id, "g"), "d0d0d0d0-0000-4000-8000-000000000000"), "main-1"]] as const) {
		const sort = sortCall(text, from, gate(false));
		assert.equal(sort.book, "reject", `${from}: a fork request no record backs is refused`);
	}
	const opened = await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(asked!) });
	assert.equal((opened.details as { main: string }).main, id, "the new main has the reserved session id");
	const start = world.herdr.commands("agent", "start").at(-1)!;
	assert.deepEqual(start.slice(start.indexOf("--session-id"), start.indexOf("--session-id") + 2), ["--session-id", id]);
	const topic = readTopic(topicsDir(world.stateDir), id)!;
	assert.deepEqual([topic.by, topic.name], ["tower", "boss fork"], "the tower's record, from the proposal");
	assert.equal(record(id).step, "opened");
	const target = world.agents.find((a) => a.id === id)!, handoff = world.broker.delivered.find((d) => d.to === id)!.message, path = record(id).movePath!;
	assert.ok(handoff.includes(`todo {"action":"import","path":${JSON.stringify(path)},"append":true}`), "the handoff says to import first");
	assert.ok(existsSync(join(forks(), `${id}.md`)), "the handoff file sb wrote");
	assert.match(readFileSync(join(forks(), `${id}.md`), "utf8"), /#2 «fork code»[\s\S]*anchor: npm test[\s\S]*#3 «fork tests»[\s\S]*waits on #2/);
	await target.run();
	const imported = await target.call("todo", { action: "import", path, append: true });
	assert.equal(imported.isError, false, textOf(imported.result));
	await world.quiet();
	const got = ledgers.get(id)!.state.tasks;
	assert.equal(got[0]?.metadata?.priority, "urgent", "the fork carried the source ledger's grant outside a boss turn");
	assert.deepEqual(got.map((t: Task) => [t.id, t.subject, t.uid, t.origin, t.blockedBy]), [[1, "fork code", kept[0], { session: "main-1", id: 2 }, undefined], [2, "fork tests", kept[1], { session: "main-1", id: 3 }, [1]]]);
	assert.deepEqual([record(id).step, record(id).imported!.ids], ["imported", [{ from: 2, to: 1 }, { from: 3, to: 2 }]]);
	assert.ok(!existsSync(path), "the move file is removed once imported");
	assert.deepEqual(await board(target), ["fork code", "fork tests"], "the new main's board fills from its imported list");
	const milestone = world.broker.delivered.find((d) => d.to === "tower-wA" && d.from === id && /why=milestone/.test(d.message))!;
	assert.match(milestone.message, new RegExp(`fork=${id}`));
	assert.match(bare(milestone.message), /^sb fork: imported 2 todos of fork [0-9a-f]{8} from main «sb work» \(session main-1\): #2→#1, #3→#2; topic «boss fork»\. No done report/);
	assert.deepEqual(sortCall(milestone.message, id, gate(false)), { book: "milestone", wake: false }, "the tower's gate records it and wakes no run");
	assert.deepEqual(sortCall(milestone.message, id, gate(true)), { book: "milestone", wake: true }, "unless it answers what the tower asked that main");
	assert.deepEqual(sortCall(milestone.message, "someone-else", gate(false)), { book: "milestone", wake: true }, "from another sender it is a plain milestone of a main the tower opened");
	assert.equal(sortCall(asked!, "main-1", gate(false)).book, "reject", "a late request of an imported fork is refused");
});

const split = { ids: [2, 3], topic: TOPIC, why: "split" };
async function stalled() {
	let now = Date.now();
	const w = await setup({ now: () => now });
	const made = await w.m.tool("boss_fork", split), { id } = made.details as { id: string };
	const advance = () => { now += 6 * 60_000; };
	return { ...w, made, id, advance, inspect: (retry?: number) => w.m.tool("boss_fork", { fork: id, ...(retry !== undefined && { retry }) }) };
}

test("a delivered request is not an open: the source sees a stall and the exact next call without replaying anything", async () => {
	const { m, made, id, inspect, advance, ledger } = await stalled();
	const file = join(forks(), `${id}.json`), before = readFileSync(file, "utf8");
	assert.match(textOf(made), /unconfirmed/i);
	assert.match(textOf(await inspect()), /unconfirmed/i);
	await inspect(1); // too soon
	advance();
	const status = textOf(await inspect());
	assert.match(status, /stalled.*unconfirmed/i);
	assert.ok(status.includes(`boss_fork {"fork":"${id}","retry":1}`), status);
	assert.ok(status.includes(record(id).movePath!));
	assert.match(status, /do not work/i);
	const turn = JSON.stringify(await m.fireAll("before_agent_start", { prompt: "status?", systemPromptOptions: { sections: {} } }));
	assert.match(turn, /stalled/i);
	assert.ok(turn.includes(id));
	assert.equal(readFileSync(file, "utf8"), before, "a look is read-only");
	assert.equal(readTopic(topicsDir(world.stateDir), id), undefined);
	assert.equal(request("tower-wA").length, 1);
	assert.equal(ledger.changes.filter(x => x.op === "move").length, 1);
	assert.equal(world.herdr.commands("tab", "create").length, 0);
});

test("even an old asked record with no last-ask time is not blindly sent again by the original ids", async () => {
	const { m, id, inspect, advance } = await stalled();
	const old = record(id);
	delete old.lastAsk;
	writeFileSync(join(forks(), `${id}.json`), JSON.stringify(old));
	advance();
	const looked = await m.tool("boss_fork", split);
	assert.equal(request("tower-wA").length, 1);
	assert.match(textOf(looked), /stalled/i);
	await inspect(1);
	assert.equal(request("tower-wA").length, 2);
});

test("one deliberate retry after recovery, a delayed original and a late duplicate give one tab and one import of the original move", async () => {
	const { tower, id, advance, inspect, ledger, ledgers } = await stalled();
	const original = record(id), first = request("tower-wA")[0]!;
	advance();
	await Promise.all([inspect(1), inspect(1)]);
	advance();
	await inspect(1); // old decision, even after the next stall
	const sent = request("tower-wA");
	assert.equal(sent.length, 2);
	assert.equal(record(id).asks, 2);
	assert.deepEqual([record(id).moveId, record(id).movePath], [original.moveId, original.movePath]);
	assert.equal(ledger.changes.filter(x => x.op === "move").length, 1);
	assert.ok(sent[1]!.includes(`why=fork fork=${id}`));
	const open = (message: string) => tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(message) });
	await Promise.all([open(first), open(sent[1]!)]);
	assert.match(textOf(await inspect()), /opened.*import.*pending/i);
	await inspect(2);
	const target = world.agents.find(a => a.id === id)!, path = original.movePath!, copy = join(forks(), "copy");
	writeFileSync(copy, readFileSync(path));
	for (const file of [path, copy]) assert.equal((await target.call("todo", { action: "import", path: file, append: true })).isError, false);
	await world.quiet();
	assert.match(textOf(await inspect()), /imported.*#2→#1.*#3→#2/i);
	await inspect(2);
	await assert.rejects(open(first), /imported/);
	assert.equal(world.herdr.commands("tab", "create").length, 1);
	assert.equal(request("tower-wA").length, 2);
	assert.deepEqual(ledgers.get(id)!.state.receivedMoves, [original.moveId]);
	assert.equal(ledgers.get(id)!.state.tasks.length, 2);
	assert.equal(world.broker.delivered.filter(x => x.to === id && x.message.includes("forked part")).length, 1);
});

test("separate openers racing before the target joins cannot both launch it", async () => {
	const { id } = await stalled();
	const starts = () => world.herdr.commands("agent", "start").filter(cmd => cmd.includes(id));
	let handoffs = 0;
	const make = () => opener({ run: world.herdr.runFor("wA:p7"), sleep: () => new Promise<void>(resolve => setImmediate(resolve)), workspaceId: "wA", cwd: world.stateDir,
		sessions: () => world.broker.sessionList(), send: async () => { handoffs++; return { status: "sent" }; }, tower: () => ({ id: "tower-wA", name: "tower" }), stateDir: world.stateDir });
	const args = { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) };
	const results = await Promise.allSettled([make()(args), make()(args)]);
	assert.ok(results.some(r => r.status === "fulfilled" && r.value.main === id), JSON.stringify(results));
	assert.equal(starts().length, 1);
	assert.equal(world.herdr.commands("tab", "create").length, 1);
	assert.equal(handoffs, 1);
	assert.equal(record(id).step, "opened");
});

test("a living opener holds its claim even after a long stall, but a dead opener no longer strands the fork", async () => {
	const { id, tower, inspect, advance } = await stalled();
	const file = join(forks(), `${id}.json`), open = () => tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA").at(-1)!) });
	writeFileSync(file, JSON.stringify({ ...record(id), opening: process.pid }));
	advance(); advance(); advance();
	assert.match(textOf(await inspect(1)), /ambiguous/i);
	await assert.rejects(open(), /in progress/);
	assert.equal(request("tower-wA").length, 1);
	const exited = spawnSync(process.execPath, ["-e", "0"]);
	assert.equal(exited.status, 0);
	writeFileSync(file, JSON.stringify({ ...record(id), opening: exited.pid }));
	const before = readFileSync(file, "utf8");
	assert.match(textOf(await inspect()), /stalled/i);
	assert.equal(readFileSync(file, "utf8"), before, "a look does not clear the claim");
	const opening = { pid: exited.pid, at: Date.now(), token: "interrupted" };
	writeFileSync(file, JSON.stringify({ ...record(id), opening }));
	await Promise.all([inspect(1), inspect(1)]);
	assert.equal(request("tower-wA").length, 2);
	await open();
	assert.equal(record(id).step, "opened");
	assert.equal(record(id).opening, undefined);
	assert.equal(world.herdr.commands("tab", "create").length, 1);
});

test("a legacy topic alone blocks a racing launch, but not a deliberate pickup after the startup and trust window", async () => {
	const { id, tower, inspect, advance } = await stalled();
	const dir = topicsDir(world.stateDir), path = join(dir, `${id}.json`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(path, "{}\n");
	advance();
	assert.match(textOf(await inspect(1)), /ambiguous/i);
	const earlier = new Date(Date.now() - 20 * 60_000);
	utimesSync(path, earlier, earlier);
	assert.match(textOf(await inspect()), /stalled/i);
	await inspect(1);
	assert.equal(request("tower-wA").length, 2);
	await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[1]!) });
	assert.equal(record(id).step, "opened");
	assert.equal(world.herdr.commands("tab", "create").length, 1);
});

test("a recycled pane id does not strand an opened fork; a matching session file still wins over a different terminal", async () => {
	const { id, tower, inspect, advance } = await stalled();
	const open = () => tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA").at(-1)!) });
	await open();
	const target = world.agents.find(a => a.id === id)!;
	await target.stop("quit");
	const pane = world.herdr.pane(target.pane);
	const fork = readFork(forks(), id)!;
	assert.equal(fork.launchTerminal, pane.terminal_id);
	assert.equal(fork.opened?.terminal, pane.terminal_id);
	pane.terminal_id = "replacement";
	pane.agent_session = { value: `/sessions/date_${id}.jsonl` };
	advance();
	assert.match(textOf(await inspect(1)), /ambiguous/i);
	pane.agent_session = { value: "/sessions/date_unrelated.jsonl" };
	await inspect(1);
	assert.equal(request("tower-wA").length, 2);
	await open();
	assert.notEqual(world.agents.filter(a => a.id === id).at(-1)!.pane, target.pane);
	assert.equal(world.herdr.pane(target.pane).terminal_id, "replacement");
});

test("a disconnected pane is not a dead main, even to a delayed tower request", async () => {
	const { tower, id, inspect, advance } = await stalled();
	const open = () => tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) });
	await open();
	const target = world.agents.find(a => a.id === id)!;
	world.broker.disconnect(target);
	advance();
	await assert.rejects(open(), /ambiguous|still.*pane/i);
	assert.match(textOf(await inspect(1)), /ambiguous/i);
	assert.equal(request("tower-wA").length, 1);
	assert.equal(world.herdr.commands("tab", "create").length, 1);
});

test("when a pane alone names the reserved session or a net read fails, neither a new request nor a second tab is safe", async () => {
	const { tower, id, inspect, advance } = await stalled();
	advance();
	world.herdr.failPanes = true;
	assert.match(textOf(await inspect(1)), /ambiguous/i);
	world.herdr.failPanes = false;
	world.herdr.addTab("wA:t8", "boss fork", "wA:p8");
	world.herdr.pane("wA:p8").agent_session = { value: `/sessions/date_${id}.jsonl` };
	assert.match(textOf(await inspect(1)), /ambiguous/i);
	await assert.rejects(tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) }), /ambiguous/i);
	assert.equal(request("tower-wA").length, 1);
	assert.equal(world.herdr.commands("tab", "create").length, 0);
});

test("a mismatched move cannot be asked again or opened, even if the filename and target still match", async () => {
	const { tower, id, inspect, advance } = await stalled();
	advance();
	const path = record(id).movePath!, file = JSON.parse(readFileSync(path, "utf8"));
	for (const change of [{ moveId: id }, { to: "other" }, { from: "other" }, { tasks: file.tasks.slice(1) }, { tasks: [{ ...file.tasks[0], uid: "t_aaaaaaaaaa" }, file.tasks[1]] }]) {
		writeFileSync(path, JSON.stringify({ ...file, ...change }));
		await assert.rejects(tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) }), /original move/i);
		await assert.rejects(inspect(1), /original move/i);
	}
	assert.equal(request("tower-wA").length, 1);
	assert.equal(world.herdr.commands("tab", "create").length, 0);
});

test("after open, a substitute batch cannot count as the fork's import or consume its move file", async () => {
	const { tower, id, ledgers } = await stalled();
	await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) });
	const target = world.agents.find(a => a.id === id)!, path = record(id).movePath!, file = JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(path, JSON.stringify({ ...file, moveId: id, tasks: file.tasks.slice(1) }));
	const wrong = await target.call("todo", { action: "import", path, append: true });
	assert.equal(wrong.isError, true);
	assert.deepEqual(ledgers.get(id)!.state.tasks, []);
	assert.equal(record(id).step, "opened");
	assert.ok(existsSync(path));
});

test("a todo whose child still runs is refused, naming the todo and the child, by boss_fork and by the ledger's move; once the child ended it moves", async () => {
	const { m, ledger } = await setup();
	await m.call("todo", { action: "update", id: 2, owner: "api-worker", metadata: { herdr: { name: "api-worker", id: "0accb6d1-4380-4d51-a6d7-81dd0408d82f" } } });
	await m.call("todo", { action: "update", id: 1, owner: "doc-writer" });
	const was = (globalThis as Record<symbol, unknown>)[REGISTRY];
	(globalThis as Record<symbol, unknown>)[REGISTRY] = { runningSubagents: new Map([["0accb6d1-4380-4d51-a6d7-81dd0408d82f", { id: "0accb6d1-4380-4d51-a6d7-81dd0408d82f", name: "api-worker", agent: "worker" }], ["99999999-0000", { id: "99999999-0000", name: "doc-writer", agent: "worker" }]]) };
	try {
		await assert.rejects(m.tool("boss_fork", { ids: [1, 2, 3], topic: TOPIC, why: "split" }), /todo #1 «spec» has a child that still runs: worker «doc-writer» \(run 99999999\)[\s\S]*todo #2 «fork code» has a child that still runs: worker «api-worker» \(run 0accb6d1\)[\s\S]*nothing moved/);
		assert.ok(!existsSync(forks()) || readdirSync(forks()).length === 0, "nothing reserved");
		const moved = await m.call("todo", { action: "move", ids: [2, 3], to: "sess-anywhere" });
		assert.equal(moved.isError, true);
		assert.match(textOf(moved.result), /guard sb-fork refused: sb: todo #2 «fork code» has a child that still runs: worker «api-worker» \(run 0accb6d1\)/);
		assert.deepEqual(ledger.state.tasks.map((t) => t.status), ["pending", "pending", "pending"], "nothing moved");
	} finally {
		(globalThis as Record<symbol, unknown>)[REGISTRY] = was;
	}
	const forked = await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" });
	assert.match(textOf(forked), /^Moved #2, #3/);
});

test("a child that outlived its parent's restart still holds its todo: a Herdr pane runs its bound session file, and with no pane list the todo stays as unknown", async () => {
	const { m, ledger } = await setup();
	const run = { name: "api-worker", id: "0accb6d1-4380-4d51-a6d7-81dd0408d82f", pane: "wA:p6", session: "/tmp/sb-fork-child/0accb6d1.jsonl" };
	await m.call("todo", { action: "update", id: 2, owner: "api-worker", metadata: { herdr: { ...run, runs: [run] } } });
	// The registry of the restarted parent holds no run: only Herdr still shows the child.
	world.herdr.addTab("wA:t6", "api-worker", "wA:p6");
	world.herdr.pane("wA:p6").agent_session = { value: run.session };
	await assert.rejects(m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" }), /todo #2 «fork code» has a child that still runs: subagent «api-worker» in pane wA:p6[\s\S]*nothing moved/);
	const moved = await m.call("todo", { action: "move", ids: [2, 3], to: "sess-anywhere" });
	assert.match(textOf(moved.result), /guard sb-fork refused: sb: todo #2 «fork code» has a child that still runs: subagent «api-worker» in pane wA:p6/);
	world.herdr.failPanes = true;
	await assert.rejects(m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" }), /todo #2 «fork code» is bound to subagent «api-worker», and sb cannot tell whether it still runs: Herdr's pane list did not answer[\s\S]*nothing moved/);
	world.herdr.failPanes = false;
	// The pane now runs another session: the child is gone, and the todo moves.
	world.herdr.pane("wA:p6").agent_session = { value: "/tmp/sb-fork-child/other.jsonl" };
	assert.match(textOf(await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })), /^Moved #2, #3/);
	assert.equal(ledger.state.tasks[1]!.status, "deleted");
});

/** The record of a fork that reserved `id` for #2 and #3 of main-1 and stopped before its move answered (fork-review-F005: the proof a pickup needs). */
const reserved = (id: string, cwd: string, extra: Record<string, unknown> = {}) => createFork(forks(), { v: 1, id, source: { id: "main-1", name: "sb work", workspace: "wA", cwd }, ids: [2, 3], tasks: [{ id: 2, subject: "fork code" }, { id: 3, subject: "fork tests" }], topic: { name: "boss fork", scope: TOPIC.scope, repos: [cwd] }, why: "split", replies: [], step: "reserved", at: Date.now(), asks: 0, ...extra });

test("a fork that stopped halfway is picked up by the same call: a lost move result, and a new main that died before its import", async () => {
	const { r, tower, m, ledger, ledgers } = await setup();
	// The fork reserved its id, the move committed, and its result was lost.
	const lost = "0b6f8f9e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
	reserved(lost, r.sb);
	assert.equal((await m.call("todo", { action: "move", ids: [2, 3], to: lost })).isError, false);
	const moves = () => ledger.changes.filter((c) => c.op === "move").length;
	assert.equal(moves(), 1);
	const picked = await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" });
	assert.match(textOf(picked), /^Picked up fork 0b6f8f9e: its move committed and its result was lost/);
	assert.equal(moves(), 1, "no second move: the ledger rebuilt the file from its tombstones");
	assert.equal(record(lost).step, "asked");
	assert.equal(request("tower-wA").length, 1);
	// The tower opens it; the new main dies before it imports, and its sb reminded it at its turn.
	await tower.tool("boss_open_main", { fork: lost, sender: "main-1", request: bare(request("tower-wA")[0]!) });
	const first = world.agents.find((a) => a.id === lost)!;
	const turn = async (start: Record<string, unknown>) => (await first.fireAll("before_agent_start", { ...start, systemPromptOptions: { sections: {} } })) as { message?: { customType: string; content: string } }[];
	const handoff = world.broker.delivered.find((d) => d.to === lost)!.message;
	assert.ok(!(await turn({ messageType: "custom", message: { customType: "intercom_message", content: handoff } })).some((x) => x.message?.customType === "straw-boss-fork"), "the turn its handoff starts carries the import call itself");
	first.transcript.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "reading the handoff" }] } });
	const reminded = await turn({ messageType: "user", prompt: "go" });
	assert.ok(reminded.some((x) => x.message?.customType === "straw-boss-fork" && x.message.content.includes(`"path":${JSON.stringify(record(lost).movePath)}`)), "reminded to import");
	await first.stop("quit");
	world.herdr.panes = world.herdr.panes.filter((p) => p.pane_id !== first.pane);
	const again = await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" });
	assert.match(textOf(again), /^Picked up fork 0b6f8f9e: its main is not live; asked the tower again/);
	assert.equal(request("tower-wA").length, 2);
	await tower.tool("boss_open_main", { fork: lost, sender: "main-1", request: bare(request("tower-wA")[1]!) });
	const second = world.agents.filter((a) => a.id === lost).at(-1)!;
	assert.notEqual(second, first, "a new pi under the same session id");
	assert.equal((await second.call("todo", { action: "import", path: record(lost).movePath!, append: true })).isError, false);
	await world.quiet();
	assert.equal(record(lost).step, "imported");
	assert.deepEqual(ledgers.get(lost)!.state.tasks.map((t) => t.subject), ["fork code", "fork tests"]);
	const done = await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" });
	assert.match(textOf(done), /^Fork 0b6f8f9e is done: main .* holds the todos as #1, #2/);
});

/** The new main of fork `id` as the opener leaves it when it stops after the main joined and before its topic and handoff (fork-review-F001): its own tab and pane, joined as a main, with nothing sent. */
async function joinedUnsent(id: string, r: { sb: string }, moves: string, ledgers: Map<string, Ledger>) {
	world.herdr.addTab("wA:t8", "boss fork");
	world.herdr.addPane("wA:p8", "wA:t8").tokens = { sb_open_main: "1", sb_opened_by: "main-1" };
	const a = world.agent({ id, name: "main · boss fork", pane: "wA:p8", tab: "wA:t8", env: { STRAW_BOSS_ROLE: "main" } });
	a.cwd = r.sb;
	ledgers.set(id, attachLedger(a, moves));
	await a.start();
	await world.quiet();
	return a;
}

test("a fork's handoff file is whole: it is written aside and renamed into place, and a pickup writes it again from the move file", async () => {
	const { m } = await setup();
	const id = ((await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })).details as { id: string }).id, file = join(forks(), `${id}.md`);
	const whole = readFileSync(file, "utf8");
	assert.deepEqual(readdirSync(forks()).filter((n) => n.includes(".tmp")), [], "no temporary file left");
	writeFileSync(file, whole.slice(0, 40)); // as a write cut short would leave it (fork-review-F007)
	await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" });
	assert.equal(readFileSync(file, "utf8"), whole, "the pickup wrote it whole again");
});

test("only a fork of this main, with all its ids and its own move, is picked up: a plain move's tombstones, a part of a fork, and another main's fork are refused", async () => {
	const { r, m } = await setup();
	await m.call("todo", { action: "create", tasks: [{ subject: "four" }, { subject: "five" }] }); // #4, #5
	const plain = "5a6b7c8d-1111-4222-8333-944455556666";
	assert.equal((await m.call("todo", { action: "move", ids: [4, 5], to: plain })).isError, false);
	await assert.rejects(m.tool("boss_fork", { ids: [4, 5], topic: TOPIC, why: "adopt" }), /#4, #5 moved to session 5a6b7c8d with a todo move that no fork of this main recorded: sb takes over no plain move; nothing changed/);
	assert.ok(!existsSync(join(forks(), `${plain}.json`)), "no record made for it");
	assert.equal(request("tower-wA").length, 0, "the tower is not asked");
	const id = ((await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })).details as { id: string }).id;
	await assert.rejects(m.tool("boss_fork", { ids: [2], topic: TOPIC, why: "split" }), new RegExp(`fork ${id.slice(0, 8)} moved #2, #3: give all of them to pick it up`));
	// A record that names another main for the session the tombstones point at.
	await m.call("todo", { action: "create", tasks: [{ subject: "six" }, { subject: "seven" }] }); // #6, #7
	const theirs = "7e8f9a0b-2222-4333-8444-a55566667777";
	createFork(forks(), { v: 1, id: theirs, source: { id: "main-2", name: "other", workspace: "wA", cwd: r.sb }, ids: [6, 7], tasks: [{ id: 6, subject: "six" }, { id: 7, subject: "seven" }], topic: { name: "x", scope: "y", repos: [r.sb] }, why: "x", replies: [], step: "reserved", at: Date.now(), asks: 0 });
	assert.equal((await m.call("todo", { action: "move", ids: [6, 7], to: theirs })).isError, false);
	await assert.rejects(m.tool("boss_fork", { ids: [6, 7], topic: TOPIC, why: "adopt" }), /fork 7e8f9a0b belongs to main other \(session main-2\)/);
	// A record of this main whose move id is not the tombstones' (another move reached that session).
	await m.call("todo", { action: "create", tasks: [{ subject: "eight" }] }); // #8
	const moved = "9c0d1e2f-3333-4444-8555-b66677778888";
	createFork(forks(), { v: 1, id: moved, source: { id: "main-1", name: "sb work", workspace: "wA", cwd: r.sb }, ids: [8], tasks: [{ id: 8, subject: "eight" }], topic: { name: "x", scope: "y", repos: [r.sb] }, why: "x", replies: [], step: "moved", moveId: "not-this-move", at: Date.now(), asks: 0 });
	assert.equal((await m.call("todo", { action: "move", ids: [8], to: moved })).isError, false);
	await assert.rejects(m.tool("boss_fork", { ids: [8], topic: TOPIC, why: "adopt" }), /#8 moved to session 9c0d1e2f with move [0-9a-f]{8}, and fork 9c0d1e2f recorded move not-this; nothing changed/);
});

test("a new main that joined before the opener recorded its topic and sent its handoff imports nothing until the tower's topic is on disk, then is finished in its own pane and reminded to import", async () => {
	const { r, tower, m, ledgers, moves } = await setup();
	const id = ((await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })).details as { id: string }).id;
	const target = await joinedUnsent(id, r, moves, ledgers);
	const turn = async () => (await target.fireAll("before_agent_start", { prompt: "what now?", systemPromptOptions: { sections: {} } })) as { message?: { customType: string; content: string } }[];
	// A turn another message starts, before the tower recorded the topic (fork-review-F001): no reminder, and the import itself is refused, so the todos never land under a provisional topic.
	assert.ok(!(await turn()).some((x) => x.message?.customType === "straw-boss-fork"), "no reminder before the tower's topic");
	const early = await target.call("todo", { action: "import", path: record(id).movePath!, append: true });
	assert.equal(early.isError, true);
	assert.match(textOf(early.result), /guard sb-fork refused: sb: these todos are fork [0-9a-f]{8}'s, and the tower has not recorded this main's topic yet/);
	assert.deepEqual(ledgers.get(id)!.state.tasks, [], "nothing imported");
	assert.notEqual(record(id).step, "imported");
	const again = await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" });
	assert.match(textOf(again), /^Picked up fork [0-9a-f]{8}: the tower has not opened its main yet; asked the tower again/);
	const tabs = world.herdr.commands("tab", "create").length;
	const opened = await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA").at(-1)!) });
	assert.deepEqual([(opened.details as { main: string; pane: string }).main, (opened.details as { pane: string }).pane], [id, "wA:p8"], "finished where it runs");
	assert.equal(world.herdr.commands("tab", "create").length, tabs, "no second tab");
	assert.deepEqual([readTopic(topicsDir(world.stateDir), id)?.by, readTopic(topicsDir(world.stateDir), id)?.name], ["tower", "boss fork"], "its topic is on disk");
	assert.ok(world.broker.delivered.some((d) => d.to === id && d.message.includes(`"path":${JSON.stringify(record(id).movePath)}`)), "its handoff was delivered");
	assert.equal(record(id).step, "opened");
	const repeated = await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA").at(-1)!) });
	assert.equal((repeated.details as { repeated?: boolean }).repeated, true, "a complete open is not done again");
	assert.equal(world.broker.delivered.filter((d) => d.to === id && d.message.includes("forked part of its work")).length, 1, "one handoff");
	assert.ok((await turn()).some((x) => x.message?.customType === "straw-boss-fork"), "with its topic on disk, a turn that does not carry the handoff says to import");
	assert.equal((await target.call("todo", { action: "import", path: record(id).movePath!, append: true })).isError, false);
	await world.quiet();
	assert.equal(record(id).step, "imported");
});

test("the replies a main owes move with the fork: the source is no longer reminded of them, and the new main owes them", async () => {
	const { tower, m } = await setup();
	m.transcript.push({ type: "custom_message", customType: "intercom_message", details: { from: { id: "asker-1", name: "asker" }, message: { id: "msg-1", expectsReply: true, content: { text: "when does the fork land?" }, timestamp: Date.now() } } });
	assert.deepEqual(owedOf(branch(m), "main-1", Date.now()).map((o) => o.id), ["msg-1"]);
	await assert.rejects(m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split", replies: ["msg-2"] }), /msg-2 is no reply this main owes/);
	const forked = await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split", replies: ["msg-1"] });
	const id = (forked.details as { id: string }).id;
	assert.deepEqual(owedOf(branch(m), "main-1", Date.now()), [], "handed to the fork");
	assert.match(readFileSync(join(forks(), `${id}.md`), "utf8"), /asker \(asker-1\)[\s\S]*when does the fork land\?[\s\S]*msg-1[\s\S]*intercom send/);
	await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) });
	const target = world.agents.find((a) => a.id === id)!;
	await target.call("todo", { action: "import", path: record(id).movePath!, append: true });
	await world.quiet();
	assert.deepEqual(owedOf(branch(target), id, Date.now()).map((o) => [o.id, o.from.id, o.native]), [["msg-1", "asker-1", false]], "the new main owes it, answered by a send");
});

test("the replies a fork takes are handed over once per fork wherever a stop came: the source marks them when it picks the fork up, and the new main takes them before its import counts", async () => {
	const { r, tower, m } = await setup();
	const reply = { id: "msg-1", from: { id: "asker-1", name: "asker" }, at: Date.now(), text: "when does the fork land?", tower: false };
	m.transcript.push({ type: "custom_message", customType: "intercom_message", details: { from: reply.from, message: { id: reply.id, expectsReply: true, content: { text: reply.text }, timestamp: reply.at } } });
	// The source stopped after its move committed and before it marked the replies it handed over (fork-review-F003).
	const id = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
	createFork(forks(), { v: 1, id, source: { id: "main-1", name: "sb work", workspace: "wA", cwd: r.sb }, ids: [2, 3], tasks: [{ id: 2, subject: "fork code" }, { id: 3, subject: "fork tests" }], topic: { name: "boss fork", scope: TOPIC.scope, repos: [r.sb] }, why: "split", replies: [reply], step: "reserved", at: Date.now(), asks: 0 });
	assert.equal((await m.call("todo", { action: "move", ids: [2, 3], to: id })).isError, false);
	assert.deepEqual(owedOf(branch(m), "main-1", Date.now()).map((o) => o.id), ["msg-1"], "still owed here: the stop came before the mark");
	await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" });
	assert.deepEqual(owedOf(branch(m), "main-1", Date.now()), [], "the pickup marks it handed over");
	await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" });
	const marks = (a: Agent, key: string) => a.entries.filter((e) => e.customType === "straw-boss-fork" && (e.data as Record<string, unknown>)[key] === id).length;
	assert.equal(marks(m, "fork"), 1, "one mark per fork");
	// The new main imports, and the result of its import is lost after its take-over mark was written.
	await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA").at(-1)!) });
	const target = world.agents.find((a) => a.id === id)!;
	assert.match(textOf(await target.tool("todo", { action: "import", path: record(id).movePath!, append: true })), /Appended 2 tasks/);
	target.entries.push({ customType: "straw-boss-fork", data: { v: 1, received: id, owes: [reply] } });
	assert.equal(record(id).step, "opened");
	await target.fireAll("before_agent_start", { messageType: "user", prompt: "go", systemPromptOptions: { sections: {} } });
	await world.quiet();
	assert.equal(record(id).step, "imported", "found in receivedMoves");
	assert.equal(marks(target, "received"), 1, "taken over once");
	assert.deepEqual(owedOf(branch(target), id, Date.now()).map((o) => o.id), ["msg-1"]);
	assert.equal(world.broker.delivered.filter((d) => d.from === id && /why=milestone fork=/.test(d.message)).length, 1, "one milestone");
});

test("a new main whose import counted takes the replies first, and when its milestone did not go it tells the tower at its next turn, once", async () => {
	const { tower, m } = await setup();
	m.transcript.push({ type: "custom_message", customType: "intercom_message", details: { from: { id: "asker-1", name: "asker" }, message: { id: "msg-1", expectsReply: true, content: { text: "ready?" }, timestamp: Date.now() } } });
	const id = ((await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split", replies: ["msg-1"] })).details as { id: string }).id;
	await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) });
	const target = world.agents.find((a) => a.id === id)!;
	world.broker.failing.add("tower-wA"); // the milestone does not go
	assert.equal((await target.call("todo", { action: "import", path: record(id).movePath!, append: true })).isError, false);
	await world.quiet();
	world.broker.failing.delete("tower-wA");
	assert.deepEqual(owedOf(branch(target), id, Date.now()).map((o) => o.id), ["msg-1"], "taken over before the import counted");
	assert.equal(world.broker.delivered.filter((d) => d.from === id && /why=milestone fork=/.test(d.message)).length, 0);
	await target.fireAll("before_agent_start", { messageType: "user", prompt: "go", systemPromptOptions: { sections: {} } });
	await world.quiet();
	assert.equal(world.broker.delivered.filter((d) => d.from === id && /why=milestone fork=/.test(d.message)).length, 1, "told at the next turn");
	await target.fireAll("before_agent_start", { messageType: "user", prompt: "go on", systemPromptOptions: { sections: {} } });
	await world.quiet();
	assert.equal(world.broker.delivered.filter((d) => d.from === id && /why=milestone fork=/.test(d.message)).length, 1, "and once");
});

test("the topic covers the moved todos: boss_fork refuses a proposal that misses one, and the tower's open refuses a topic that does", async () => {
	const { r, tower, m, ledger } = await setup();
	await m.call("todo", { action: "update", id: 3, metadata: { cwd: r.ttt } });
	await assert.rejects(m.tool("boss_fork", { ids: [2, 3], topic: { ...TOPIC, repos: [r.sb] }, why: "split" }), /the proposed topic does not cover todo #3 «fork tests» \(ttt\)[\s\S]*nothing moved/);
	assert.equal(ledger.state.tasks[1]!.status, "pending");
	const forked = await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" });
	const id = (forked.details as { id: string }).id;
	assert.deepEqual((record(id).topic as { repos: string[] }).repos, [r.sb, r.ttt], "repos default to what the todos target");
	const before = world.herdr.commands("tab", "create").length;
	await assert.rejects(tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!), topic: { ...TOPIC, repos: [r.sb] } }), /does not cover todo #3 «fork tests» \(ttt\)/);
	assert.equal(world.herdr.commands("tab", "create").length, before, "nothing opened");
	await assert.rejects(tower.tool("boss_open_main", { fork: id, sender: "someone-else", request: "x" }), /No live session is named or has the id "someone-else"|fork .* belongs to main main-1/);
});

test("a derived topic keeps every repository the moved todos work in, is checked as a given one is before anything moves, and a topic the open cannot write leaves the fork to ask for again", async () => {
	const { r, tower, m, ledger } = await setup();
	const repo = (n: number) => (mkdirSync(join(r.root, `repo-${n}`, ".git"), { recursive: true }), join(r.root, `repo-${n}`));
	const many = (n: number) => m.call("todo", { action: "create", tasks: Array.from({ length: n }, (_, i) => ({ subject: `work ${i}`, metadata: { cwd: repo(i) } })) });
	await many(8); // #4 to #11, each in a repository of its own, none of them the main's folder
	const eight = [4, 5, 6, 7, 8, 9, 10, 11];
	const forked = await m.tool("boss_fork", { ids: eight, topic: { name: "eight", scope: "eight repos" }, why: "split" });
	const id = (forked.details as { id: string }).id;
	assert.deepEqual((record(id).topic as { repos: string[] }).repos, eight.map((_, i) => join(r.root, `repo-${i}`)), "the eight it works in, before the main's folder");
	await many(9); // #12 to #20, in nine repositories: more than a topic holds
	const before = ledger.state.tasks.filter((t) => t.status === "deleted").length;
	await assert.rejects(m.tool("boss_fork", { ids: [12, 13, 14, 15, 16, 17, 18, 19, 20], topic: { name: "nine", scope: "too many" }, why: "split" }), /the todos work in 9 repositories, and a topic holds 8: fork them in two calls; nothing moved/);
	assert.equal(ledger.state.tasks.filter((t) => t.status === "deleted").length, before, "nothing moved");
	// The open cannot write the topic (a folder stands where its file goes): nothing opens for good, and the fork waits for the next ask.
	const blocked = join(topicsDir(world.stateDir), `${id}.json`);
	mkdirSync(join(blocked, "x"), { recursive: true });
	await assert.rejects(tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) }));
	await world.quiet(); // its pane closed, and its pi with it
	assert.equal(record(id).step, "asked", "not opened");
	rmdirSync(join(blocked, "x"));
	rmdirSync(blocked);
	await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) });
	assert.equal(record(id).step, "opened");
});

test("a main that hands over gives its forks to its successor (the boss, 2026-11-30: 「讓接班的 main 接管」): the record names the successor, which picks the fork up and is the sender its main opens for", async () => {
	const { tower, m } = await setup();
	const id = ((await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })).details as { id: string }).id;
	const handoff = join(mkdtempSync(join(tmpdir(), "sb-fork-handover-")), "handoff.md");
	writeFileSync(handoff, "# Handoff\n- the fork waits for its main\n");
	const handed = await m.tool("boss_handover", { handoff, reason: "rotate" });
	await world.quiet();
	const next = (handed.details as { main: string }).main, successor = world.agents.find((a) => a.id === next)!;
	assert.equal((record(id).source as { id: string }).id, next, "the fork is the successor's now");
	await assert.rejects(tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) }), new RegExp(`belongs to main .* \\(session ${next}\\)`));
	await assert.rejects(m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" }), new RegExp(`fork ${id.slice(0, 8)} belongs to main .* \\(session ${next}\\)`), "the old main picks it up no more");
	// Its list holds none of the moved todos' tombstones (a handover exports no deleted task): the record is the proof.
	const picked = await successor.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" });
	assert.match(textOf(picked), new RegExp(`^Picked up fork ${id.slice(0, 8)}: the tower has not opened its main yet; asked the tower again`));
	const again = request("tower-wA").at(-1)!;
	assert.match(bare(again), new RegExp(`"sender":"${next}"`));
	await tower.tool("boss_open_main", { fork: id, sender: next, request: bare(again) });
	const target = world.agents.find((a) => a.id === id)!;
	assert.equal((await target.call("todo", { action: "import", path: record(id).movePath!, append: true })).isError, false);
	await world.quiet();
	assert.deepEqual(record(id).imported!.ids, [{ from: 2, to: 1 }, { from: 3, to: 2 }], "the todos still came from main-1's list");
});

test("a handover whose handoff did not reach the successor leaves the forks with the old main, which picks them up and hands them over next time", async () => {
	const { m } = await setup();
	const id = ((await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })).details as { id: string }).id;
	const handoff = join(mkdtempSync(join(tmpdir(), "sb-fork-handover-")), "handoff.md");
	writeFileSync(handoff, "# Handoff\n- the fork waits for its main\n");
	// The successor joins, and its handoff does not go (fork-review-F008).
	const start = world.herdr.onAgentStart!;
	world.herdr.onAgentStart = (pane, args) => (args.includes("--session-id") || world.broker.failing.add(`opened-${pane.pane_id.replace(/:/g, "-")}`), start(pane, args));
	await assert.rejects(m.tool("boss_handover", { handoff, reason: "rotate" }), /did not take the handoff/);
	await world.quiet();
	assert.equal((record(id).source as { id: string }).id, "main-1", "a failed handover hands no fork on");
	assert.match(textOf(await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })), new RegExp(`^Picked up fork ${id.slice(0, 8)}`), "the old main still picks it up");
	world.broker.failing.clear();
	world.herdr.onAgentStart = start;
	const next = ((await m.tool("boss_handover", { handoff, reason: "rotate" })).details as { main: string }).main;
	assert.equal((record(id).source as { id: string }).id, next, "the next handover hands it on");
});

/** A handover of main-1 with a handoff file of its own; the successor's session id. */
const handOver = async (m: Agent) => {
	const handoff = join(mkdtempSync(join(tmpdir(), "sb-fork-handover-")), "handoff.md");
	writeFileSync(handoff, "# Handoff\n");
	const handed = await m.tool("boss_handover", { handoff, reason: "rotate" });
	await world.quiet();
	return { next: (handed.details as { main: string }).main, text: textOf(handed) };
};

test("only the recorded successor can inspect and retry by fork id, even when its own list reuses the old numbers", async () => {
	const { m, id, tower } = await stalled();
	const { next } = await handOver(m), successor = world.agents.find(a => a.id === next)!;
	const ask = { fork: id, retry: 1 };
	for (const call of [{ fork: id }, ask]) await assert.rejects(m.tool("boss_fork", call), /belongs to main/);
	await successor.tool("todo", { action: "create", tasks: [{ subject: "one" }, { subject: "two" }, { subject: "three" }] });
	await assert.rejects(successor.tool("boss_fork", { ...ask, ...split }), /alone|combine/i);
	assert.match(textOf(await successor.tool("boss_fork", { fork: id })), /unconfirmed/i);
	await successor.tool("boss_fork", ask);
	assert.equal(request("tower-wA").length, 2);
	assert.equal(world.broker.delivered.filter(d => d.from === next && d.message.includes(`why=fork fork=${id}`)).length, 1);
	await tower.tool("boss_open_main", { fork: id, sender: next, request: bare(request("tower-wA")[1]!) });
	const target = world.agents.find(a => a.id === id)!;
	assert.equal((await target.call("todo", { action: "import", path: record(id).movePath!, append: true })).isError, false);
	assert.equal(record(id).origin, m.id);
	assert.equal(record(id).step, "imported");
	assert.equal(readdirSync(forks()).filter(n => n.endsWith(".json")).length, 1);
});

test("a successor is told directly which forks it took over and how to pick them up, and reminded at each turn until each fork's main is opened", async () => {
	const { tower, m } = await setup();
	const id = ((await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })).details as { id: string }).id;
	const { next } = await handOver(m);
	const successor = world.agents.find((a) => a.id === next)!;
	const told = world.broker.delivered.filter((d) => d.to === next && d.from === "main-1" && /sb fork:/.test(d.message));
	assert.equal(told.length, 1, "one notice, from the old main");
	const call = `boss_fork {"ids":[2,3],"topic":${JSON.stringify(record(id).topic)},"why":"split"}`;
	assert.ok(bare(told[0]!.message).includes(`fork ${id} (todos #2 «fork code», #3 «fork tests» of session main-1)`), bare(told[0]!.message));
	assert.ok(bare(told[0]!.message).includes(call), "the call that picks it up");
	const turn = async () => ((await successor.fireAll("before_agent_start", { messageType: "user", prompt: "go", systemPromptOptions: { sections: {} } })) as { message?: { customType: string; content: string } }[]).filter((x) => x.message?.customType === "straw-boss-fork");
	const [first] = await turn();
	assert.ok(first?.message!.content.includes(`fork ${id} (todos #2 «fork code», #3 «fork tests» of session main-1)`) && first.message!.content.includes(call), "reminded at its turn");
	await successor.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" });
	assert.equal((await turn()).length, 1, "still reminded while the tower has not opened its main");
	await tower.tool("boss_open_main", { fork: id, sender: next, request: bare(request("tower-wA").at(-1)!) });
	assert.equal(record(id).step, "opened");
	assert.deepEqual(await turn(), [], "no reminder once its main is opened");
});

test("a handover recovers a fork whose move committed while its record still said reserved, from the old main's tombstones, before the successor takes it", async () => {
	const { r, m } = await setup();
	const id = "2e3f4a5b-6c7d-4e8f-9a0b-1c2d3e4f5a6b";
	reserved(id, r.sb);
	assert.equal((await m.call("todo", { action: "move", ids: [2, 3], to: id })).isError, false); // the move committed; its result was lost (fork-review-F009)
	const { next, text } = await handOver(m);
	assert.equal(record(id).step, "moved", "recovered before the handover");
	assert.ok(record(id).movePath && existsSync(record(id).movePath!), "its move file is there");
	assert.equal((record(id).source as { id: string }).id, next);
	assert.match(text, new RegExp(`fork ${id.slice(0, 8)} \\(#2, #3\\) went to your successor, which sb told how to pick them up`));
	const successor = world.agents.find((a) => a.id === next)!;
	assert.match(textOf(await successor.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })), new RegExp(`^Picked up fork ${id.slice(0, 8)}: the tower has not opened its main yet; asked the tower again`));
});

test("a handover leaves a reservation whose move never committed with the old main", async () => {
	const { r, m } = await setup();
	const id = "3f4a5b6c-7d8e-4f9a-8b1c-2d3e4f5a6b7c";
	reserved(id, r.sb);
	await handOver(m);
	assert.deepEqual([record(id).step, (record(id).source as { id: string }).id], ["reserved", "main-1"], "nothing moved, nothing handed on");
});

test("a handover rebuilds a fork's lost move file from the old main's tombstones before the successor takes it, since the successor's list holds none", async () => {
	const { m } = await setup();
	const id = ((await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })).details as { id: string }).id, path = record(id).movePath!;
	rmSync(path);
	const { next } = await handOver(m);
	assert.ok(existsSync(path), "rebuilt");
	assert.equal((record(id).source as { id: string }).id, next);
});

test("an integrator, a tower, a train, a member and a device's worker cannot fork", async () => {
	const { tower } = await setup({ name: "integ acme" });
	const integ = world.agents.find((a) => a.id === "main-1")!;
	assert.equal(world.herdr.pane("wA:p1").tokens.sb_duty, "integrator", "the name made it an integrator");
	await assert.rejects(integ.tool("boss_fork", { ids: [2], topic: TOPIC, why: "split" }), /An integrator does not fork/);
	assert.ok(!tower.tools.has("boss_fork"), "a tower has no boss_fork");
	const member = world.agent({ id: "mem-1", pane: "wA:p2", tab: "wA:t1" });
	await member.start();
	await assert.rejects(member.tool("boss_fork", { ids: [1], topic: TOPIC, why: "split" }), /Only a tab's main forks/);
	world.herdr.addTab("wA:t9", "train 1106m", "wA:p9");
	Object.assign(world.herdr.pane("wA:p9").tokens, { sb_open_main: "1", sb_train: "acme/2026-11-06-m", sb_opened_by: "integ-x" });
	const train = world.agent({ id: "t", pane: "wA:p9", tab: "wA:t9", env: { STRAW_BOSS_ROLE: "train" } });
	await train.start();
	await assert.rejects(train.tool("boss_fork", { ids: [1], topic: TOPIC, why: "split" }), /A train does not fork/);
	world.herdr.addTab("wA:t5", "peer work");
	world.herdr.addPane("wA:p5", "wA:t5").tokens = { sb_open_main: "1", sb_opened_by: "link:DEVICE01" };
	const peer = world.agent({ id: "peer-main", name: "peer work", pane: "wA:p5", tab: "wA:t5", env: { STRAW_BOSS_ROLE: "main" } });
	await peer.start();
	await assert.rejects(peer.tool("boss_fork", { ids: [1], topic: TOPIC, why: "split" }), /A main opened for a teammate's device \(link:DEVICE01\) does not fork/);
});

// A fork always opens (2026-12-04, the boss on the fork that waited on two unrelated tower-opened mains: 「他媽的只有兩個主代理是什麼設計」): no limit refuses it, not its source's own opened main nor the other mains
// a tower opened, and its main takes no place of its source's afterwards (its record names its session).
test("a fork opens beside its source's own opened main and other tower-opened mains, and its main counts toward no limit", async () => {
	const { tower, m } = await setup();
	world.herdr.addTab("wA:t40", "own");
	world.herdr.addPane("wA:p40", "wA:t40").tokens = { sb_role: "main", sb_opened_by: "main-1" }; // the source's own opened main
	world.herdr.addTab("wA:t41", "other");
	world.herdr.addPane("wA:p41", "wA:t41").tokens = { sb_role: "main", sb_opened_by: "other-41" }; // another sender's
	const id = ((await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })).details as { id: string }).id;
	const opened = await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) });
	assert.equal((opened.details as { main: string }).main, id, "the fork opened");
	assert.equal(record(id).step, "opened");
	world.herdr.panes = world.herdr.panes.filter((p) => p.pane_id !== "wA:p40"); // the source's own opened main finished
	await tower.tool("boss_open_main", { request: "other work", sender: "main-1" }); // the fork's main is no opened main of main-1's
	await assert.rejects(tower.tool("boss_open_main", { request: "more work", sender: "main-1" }), /already has an opened main running .*one at a time/, "a sender's one at a time still holds for what is no fork");
});

test("a fork's refusal says its todos are held in its move file and the source must not work them, and never to keep them on the source's tab", async () => {
	const { r, tower, m } = await setup();
	await m.call("todo", { action: "update", id: 3, metadata: { cwd: r.ttt } });
	const id = ((await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })).details as { id: string }).id;
	const asked = bare(request("tower-wA")[0]!);
	assert.ok(asked.includes(`held in its move file ${record(id).movePath}`) && /never tell «sb work» to keep or work them/.test(asked), asked);
	const refused = await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: asked, topic: { ...TOPIC, repos: [r.sb] } }).then(() => "", (e: Error) => e.message);
	assert.match(refused, /does not cover todo #3/);
	assert.ok(refused.includes(`fork ${id.slice(0, 8)}'s todos stay held in its move file ${record(id).movePath}`), refused);
	assert.match(refused, /the source must not work them[\s\S]*Open it again[\s\S]*never tell it to keep or work them/);
	for (const text of [asked, refused]) assert.doesNotMatch(text, /keep (them|the todos|todos)[^.]* on (your|its|the source's) (tab|list)/i);
});

test("the source is told at each turn that its fork waits to open and its todos are not its own to work, until its main opened", async () => {
	const { tower, m } = await setup();
	const id = ((await m.tool("boss_fork", { ids: [2, 3], topic: TOPIC, why: "split" })).details as { id: string }).id;
	const turn = async () => ((await m.fireAll("before_agent_start", { messageType: "user", prompt: "go", systemPromptOptions: { sections: {} } })) as { message?: { customType: string; content: string } }[]).filter((x) => x.message?.customType === "straw-boss-fork");
	const [waiting] = await turn();
	assert.ok(waiting?.message!.content.includes(`fork ${id} (todos #2 «fork code», #3 «fork tests») waits for the tower to open its main`), String(waiting?.message?.content));
	assert.ok(waiting!.message!.content.includes(`held in its move file ${record(id).movePath}`) && /do not work them/.test(waiting!.message!.content));
	await tower.tool("boss_open_main", { fork: id, sender: "main-1", request: bare(request("tower-wA")[0]!) });
	assert.deepEqual(await turn(), [], "no reminder once its main is opened");
});
