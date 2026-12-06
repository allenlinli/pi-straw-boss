import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { capDir } from "../src/capacity.ts";
import type { Pane, Session } from "../src/herdr.ts";
import { OWED_MESSAGE } from "../src/owed.ts";
import { recordPath } from "../src/roles.ts";
import { mainFacts } from "../src/server/capops.ts";
import { IDLE_MS, WRAP_MESSAGE } from "../src/wrapup.ts";
import { type Agent, settle, World } from "./fakes.ts";

// The chatter (boss 2026-12-06): every pi joins its tab as a chatter, the session role that is no main. A chatter gets none of sb's reminders meant for a main, and the first todo it creates makes it
// its tab's coordinator main, as boss_promote would, unless the tab already has one; a child, a tower, a train, and a tower run never promote this way. The wire keeps the role's old word `member`.

let world = new World();
afterEach(async () => {
	await world.stopAll();
	world = new World();
});

const text = (content: unknown) => ((content as { type: string; text?: string }[] | undefined) ?? []).map((c) => c.text ?? "").join("\n");
let calls = 0;
/** pi's tool_result for a todo call (or `flow`, with `o.tool`); what the handlers made of its content, read as pi chains them. */
async function todo(a: Agent, input: Record<string, unknown>, isError = false, o: { tool?: string; details?: unknown; settle?: false } = {}): Promise<string> {
	const ended = await a.fireChained("tool_result", { toolName: o.tool ?? "todo", toolCallId: `c-${++calls}`, input, content: [{ type: "text", text: "todo done" }], details: o.details ?? {}, isError });
	if (o.settle !== false) await settle();
	return text(ended.content);
}
const PROMOTED = /Straw Boss: your first todo made you the main agent of tab \S+, a coordinator/;

test("a chatter's first todo create promotes it to its tab's coordinator main, and it is told once", async () => {
	const a = world.agent({ id: "a", pane: "wA:p1", tab: "wA:t1" });
	await a.start();
	assert.equal(a.tokens.sb_role, "member", "the wire keeps the chatter's old word");
	assert.equal(await todo(a, { action: "list" }), "todo done", "a todo list creates nothing");
	assert.equal(a.tokens.sb_role, "member");
	assert.equal(await todo(a, { action: "create", subject: "x" }, true), "todo done", "a create that failed creates nothing");
	assert.equal(a.tokens.sb_role, "member");
	const told = await todo(a, { action: "create", subject: "plan the work" });
	assert.equal(a.tokens.sb_role, "main");
	assert.match(told, /^todo done\n/, "the todo's own result comes first");
	assert.match(told, PROMOTED);
	assert.doesNotMatch(await todo(a, { action: "create", subject: "more" }), /Straw Boss/, "told once: a main is not promoted again");
});

test("review F002: a todo the ledger refused (details.error, no isError) promotes nothing", async () => {
	const a = world.agent({ id: "a", pane: "wA:p1", tab: "wA:t1" });
	await a.start();
	assert.equal(await todo(a, { action: "create", subject: "x" }, false, { details: { error: "subject is required" } }), "todo done");
	assert.equal(a.tokens.sb_role, "member");
	assert.match(await todo(a, { action: "create", subject: "x" }), PROMOTED);
});

test("review F003: a flow expansion writes todos and promotes; a dry run, a refused or a failed one does not", async () => {
	const a = world.agent({ id: "a", pane: "wA:p1", tab: "wA:t1" });
	await a.start();
	for (const [isError, details] of [[false, { dryRun: true }], [false, { error: "no such template" }], [true, {}]] as const) {
		assert.equal(await todo(a, { name: "bugfix" }, isError, { tool: "flow", details }), "todo done", JSON.stringify(details));
		assert.equal(a.tokens.sb_role, "member");
	}
	assert.match(await todo(a, { name: "bugfix" }, false, { tool: "flow" }), PROMOTED);
	assert.equal(a.tokens.sb_role, "main");
});

test("review F004: creates in parallel in one turn promote once and say so once", async () => {
	const a = world.agent({ id: "a", pane: "wA:p1", tab: "wA:t1" });
	await a.start();
	const told = await Promise.all([1, 2, 3].map((n) => todo(a, { action: "create", subject: `t${n}` }, false, { settle: false })));
	await settle();
	assert.equal(told.filter((x) => PROMOTED.test(x)).length, 1, told.join(" | "));
	assert.equal(a.tokens.sb_role, "main");
});

test("a batch create, an import, and a move file imported into a chatter promote it the same way", async () => {
	for (const [i, input] of ([{ action: "create", tasks: [{ subject: "one" }, { subject: "two" }] }, { action: "import", path: "todos.json" }, { action: "import", path: "move.json", append: true }] as Record<string, unknown>[]).entries()) {
		const a = world.agent({ id: `c${i}`, pane: `wA:p${i + 1}`, tab: `wA:t${i + 1}` });
		await a.start();
		assert.match(await todo(a, input), PROMOTED, JSON.stringify(input));
		assert.equal(a.tokens.sb_role, "main", JSON.stringify(input));
	}
});

test("a chatter in a tab that has a main is not promoted by its todo: the todo stands, and it is told once who the tab's main is", async () => {
	const a = world.agent({ id: "a", name: "lead", pane: "wA:p1", tab: "wA:t1" }), b = world.agent({ id: "b", name: "helper", pane: "wA:p2", tab: "wA:t1" });
	await Promise.all([a.start(), b.start()]);
	await a.promote();
	const told = await todo(b, { action: "create", subject: "look at the logs" });
	assert.deepEqual([a.tokens.sb_role, b.tokens.sb_role], ["main", "member"], "a live main is never taken over");
	assert.match(told, /^todo done\n/);
	assert.match(told, /Straw Boss: tab \S+ already has a main agent, lead, so this todo did not promote you: you stay a chatter/);
	assert.doesNotMatch(told, PROMOTED);
	assert.equal(await todo(b, { action: "create", subject: "again" }), "todo done", "told once");
	assert.equal(b.tokens.sb_role, "member");
});

test("review F001: after a refusal a chatter's later todos ask Herdr nothing", async () => {
	const a = world.agent({ id: "a", pane: "wA:p1", tab: "wA:t1" }), b = world.agent({ id: "b", pane: "wA:p2", tab: "wA:t1" });
	await Promise.all([a.start(), b.start()]);
	await a.promote();
	await todo(b, { action: "create", subject: "first" });
	await world.quiet();
	const before = world.herdr.calls.length;
	for (const n of [1, 2, 3]) await todo(b, { action: "create", subject: `more ${n}` }, false, { settle: false });
	assert.deepEqual(world.herdr.calls.slice(before), [], "no promotion is tried again");
	assert.equal(b.tokens.sb_role, "member");
});

test("a child never promotes by its todos, nor does a tower", async () => {
	const child = world.agent({ id: "kid", pane: "wA:p5", tab: "wA:t1", env: { PI_SUBAGENT_ID: "run-1" } });
	await child.start();
	assert.equal(await todo(child, { action: "create", subject: "x" }), "todo done");
	assert.equal(child.tokens.sb_role, undefined, "a child joins no net");
	const tower = world.tower("tower-wA", "wA:t7", "wA:p7");
	await tower.start();
	assert.equal(await todo(tower, { action: "create", subject: "x" }), "todo done");
	assert.equal(tower.tokens.sb_role, "tower");
});

test("an old role record that names `member` is no claim: the session starts and stays a chatter, and a chatter writes no record", async () => {
	const a = world.agent({ id: "a", pane: "wA:p1", tab: "wA:t1" });
	a.file = join(world.stateDir, "sessions", "a.jsonl");
	const record = recordPath(world.stateDir, a.file);
	mkdirSync(dirname(record), { recursive: true });
	writeFileSync(record, JSON.stringify({ role: "member", pane: "wA:p1", tab: "wA:t1", workspace: "wA", file: a.file, at: Date.now() - 60_000 }));
	await a.start();
	assert.equal(a.tokens.sb_role, "member");
	assert.deepEqual(a.notices.filter((n) => n.level === "warning"), []);
	assert.match((await a.run())["straw-boss"] ?? "", /^Straw Boss: you are a chatter in tab /);
	assert.equal(JSON.parse(readFileSync(record, "utf8")).role, "member", "the record is left as it was: a chatter writes none");
});

test("a chatter gets no idle nudge, no owed-reply reminder, no capacity file, and the server's stale and capacity notices count no chatter", async () => {
	let off = 0;
	const looks: (() => Promise<void>)[] = [];
	const a = world.agent({ id: "a", pane: "wA:p1", tab: "wA:t1" }), b = world.agent({ id: "b", pane: "wA:p2", tab: "wA:t1", deps: { now: () => Date.now() + off, idleLook: (fn) => (looks.push(fn), () => {}) } });
	await Promise.all([a.start(), b.start()]);
	await a.promote();
	await todo(b, { action: "create", subject: "my own work" }); // its todo engages it (engaged.ts): only its role keeps the nudge away
	assert.equal(b.tokens.sb_role, "member");
	assert.ok(b.entries.some((e) => (e.data as { engaged?: number }).engaged), "engaged");
	await b.fire("agent_start");
	await b.fire("agent_settled");
	off += 2 * IDLE_MS;
	await looks.at(-1)!();
	await settle();
	assert.deepEqual(b.sent.filter((m) => m.customType === WRAP_MESSAGE), [], "no idle nudge");
	b.transcript.push({ type: "custom_message", id: "m1", customType: "intercom_message", details: { from: { id: "x", name: "asker" }, message: { id: "m1", expectsReply: true, content: { text: "ready?" }, timestamp: Date.now() } } }, { type: "message", id: "m2", message: { role: "assistant", content: [] } });
	const before = (await b.fireAll("before_agent_start", { prompt: "go", systemPromptOptions: { sections: {} } })) as { message?: { customType: string } }[];
	assert.deepEqual(before.filter((r) => r.message?.customType === OWED_MESSAGE), [], "no owed reminder");
	await b.fire("turn_end");
	assert.equal(existsSync(join(capDir(join(world.stateDir, "board")), "b.json")), false, "no capacity file: the stale reminder never reads one");
	const s = (id: string, p: string): Session => ({ id, name: id, status: "idle", herdrLocation: { status: "current", paneId: p, workspace: { id: "wA", label: "A" }, tab: { id: "wA:t1", label: "t" } } } as Session);
	const pane = (id: string, role: string): Pane => ({ pane_id: id, tab_id: "wA:t1", workspace_id: "wA", agent: "pi", agent_status: "idle", tokens: { sb_role: role } });
	assert.deepEqual(mainFacts([s("a", "p1"), s("b", "p2")], [pane("p1", "main"), pane("p2", "member")], join(world.stateDir, "board"), Date.now(), () => undefined).map((f) => f.session), ["a"], "the server's watch reads mains and trains only");
});
