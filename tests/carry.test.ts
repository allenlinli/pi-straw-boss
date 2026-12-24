import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { type Agent, World } from "./fakes.ts";
import { attachLedger } from "./ledger-fake.ts";
import { repos } from "./topic-fixture.ts";
import { capDir, readCaps } from "../src/capacity.ts";
import { CARRY_MESSAGE, CARRY_MS, carryDir, heirOf, readCarry, writeCarry } from "../src/carry.ts";
import { CLAIMS, type Mark } from "../src/claims.ts";
import { recordPath } from "../src/roles.ts";
import { claimItem, poolKey, postItem, readItem } from "../src/pool/store.ts";

// The todo carry (docs/specs/2026-12-02-todo-pool.md §5, G1 to G5): a rotation's or a handover's successor imports its predecessor's list before it creates a todo; the import ends the carry, by the handoff's file or
// by the predecessor's session file; a carry lapses after 30 minutes; the first message names both imports and never says "recreate"; a main that handed over counts no work; and a handover's heir mark stands
// from the moment the successor's id is known.

let world = new World();
afterEach(async () => {
	await world.stopAll();
	world = new World();
});
const NEXT = "rot-next-1";
const ctxOf = (a: Agent) => (a as unknown as { ctx: Record<string, unknown> }).ctx;
const told = (a: Agent) => a.sent.filter((m) => m.customType === "straw-boss-rotate");
const errorOf = (r: { result: { content: { text?: string }[] }; isError: boolean }) => (r.isError ? r.result.content.map((c) => c.text).join("") : "");

/** pi's ctx.newSession, as tests/rotate.test.ts drives it: the old session ends, the new one gets the ledger and sb's `setup`, then starts. */
function piRuntime(old: Agent, moves: string) {
	let next: Agent | undefined;
	Object.assign(ctxOf(old), {
		waitForIdle: async () => {},
		newSession: async (opts: { parentSession?: string; setup?: (sm: unknown) => Promise<void> }) => {
			const previous = old.file;
			await old.stop("new");
			const n = (next = world.agent({ id: NEXT, name: "", pane: old.pane }));
			n.file = join(dirname(previous!), `2026-12-02T01-00-00-000Z_${NEXT}.jsonl`);
			n.cwd = old.cwd;
			attachLedger(n, moves);
			const sm = { getSessionId: () => n.id, getSessionFile: () => n.file, appendCustomEntry: (customType: string, data: unknown) => void n.entries.push({ customType, data }), appendSessionInfo: (name: string) => void (n.name = name) };
			await opts.setup?.(sm);
			await n.fire("session_start", { reason: "new", previousSessionFile: previous });
			await world.quiet();
			return { cancelled: false };
		},
	});
	return () => next!;
}

/** A main with two todos that rotates; the old session's journal holds its last `todo/v1` entry, as pi's file would. */
async function rotated(o: { unwritable?: boolean; before?: (m: Agent, r: ReturnType<typeof repos>) => Promise<void> } = {}) {
	const r = repos(), moves = mkdtempSync(join(tmpdir(), "sb-carry-moves-"));
	const m = world.agent({ id: "main-1", name: "box watch", pane: "wA:p1", tab: "wA:t1", deps: { ask: async () => ({ ok: true, watches: [] }) } });
	m.file = join(mkdtempSync(join(tmpdir(), "psb-carry-s-")), "2026-12-02T00-00-00-000Z_main-1.jsonl");
	m.cwd = r.sb;
	attachLedger(m, moves);
	await m.start();
	await m.promote();
	await m.run();
	await m.call("todo", { action: "create", tasks: [{ subject: "spec", anchor: "npm run check" }, { subject: "code", anchor: "npm test" }] });
	await o.before?.(m, r);
	const handoff = join(mkdtempSync(join(tmpdir(), "psb-carry-h-")), "handoff.md");
	writeFileSync(handoff, "# Handoff\n");
	const last = m.entries.filter((e) => e.customType === "todo/v1").at(-1)!;
	writeFileSync(m.file, `${JSON.stringify({ type: "custom", customType: "todo/v1", data: last.data })}\n`);
	const next = piRuntime(m, moves);
	await m.tool("boss_rotate", { handoff, reason: "a fresh context" });
	if (o.unwritable) { const path = handoff.replace(/\.md$/, ".todos.json"); writeFileSync(path, ""); (await import("node:fs")).rmSync(path); (await import("node:fs")).mkdirSync(path); }
	const token = String(m.userSent.at(-1)!.content).split(" ")[1]!;
	await m.commands.get("sb-rotate")!.handler(token, ctxOf(m));
	await world.quiet();
	return { m, n: next(), handoff, path: handoff.replace(/\.md$/, ".todos.json") };
}

test("after a rotation, a create before the import is refused naming both imports; an update passes; the import by path ends the carry", async () => {
	const { m, n, path } = await rotated();
	const carry = readCarry(world.stateDir, NEXT)!;
	assert.deepEqual([carry.from, carry.fromFile, carry.todosPath], ["main-1", m.file, path], "the successor's carry names its predecessor, its session file and the handoff's list");
	const refused = await n.call("todo", { action: "create", tasks: [{ subject: "new work" }] });
	assert.equal(refused.isError, true);
	assert.ok(errorOf(refused).includes(JSON.stringify({ action: "import", path })), "the file's import");
	assert.ok(errorOf(refused).includes(JSON.stringify({ action: "import", session: m.file })), "and the session's");
	const flow = await n.call("todo", { action: "import", flow: "ship", tasks: [{ subject: "step" }] });
	assert.equal(flow.isError, true, "a flow's import adds work too");
	const imported = await n.call("todo", { action: "import", path });
	assert.equal(imported.isError, false, errorOf(imported));
	assert.equal(readCarry(world.stateDir, NEXT), undefined, "the import ended the carry");
	assert.equal((await n.call("todo", { action: "update", id: 1, status: "completed" })).isError, false);
	assert.equal((await n.call("todo", { action: "create", tasks: [{ subject: "new work" }] })).isError, false, "creates pass once the list came over");
});

test("the import by the predecessor's session file ends the carry too", async () => {
	const { m, n } = await rotated();
	const imported = await n.call("todo", { action: "import", session: m.file });
	assert.equal(imported.isError, false, errorOf(imported));
	assert.equal(readCarry(world.stateDir, NEXT), undefined);
	assert.equal((await n.call("todo", { action: "create", tasks: [{ subject: "more" }] })).isError, false);
});

test("a carry lapses after 30 minutes: the create passes and the main is told once", async () => {
	const { n } = await rotated();
	const c = readCarry(world.stateDir, NEXT)!;
	writeCarry(world.stateDir, NEXT, { ...c, at: Date.now() - CARRY_MS - 1000 });
	assert.equal((await n.call("todo", { action: "create", tasks: [{ subject: "new work" }] })).isError, false);
	assert.equal(existsSync(join(carryDir(world.stateDir), `${encodeURIComponent(NEXT)}.json`)), false);
	const lines = (await n.fireAll("before_agent_start", { prompt: "go", systemPromptOptions: { sections: {} } })).flatMap((a) => ((a as { message?: { customType: string; content: string } } | undefined)?.message ? [(a as { message: { customType: string; content: string } }).message] : [])).filter((x) => x.customType === CARRY_MESSAGE);
	assert.equal(lines.length, 1);
	assert.match(lines[0]!.content, /lapsed after 30 minutes/);
	assert.equal((await n.fireAll("before_agent_start", { prompt: "go", systemPromptOptions: { sections: {} } })).filter((a) => (a as { message?: { customType?: string } } | undefined)?.message?.customType === CARRY_MESSAGE).length, 0, "once");
});

test("the first message names the file's import and never says recreate", async () => {
	const { n, path } = await rotated();
	const first = told(n)[0]!.content;
	assert.doesNotMatch(first, /recreate the todos/i);
	assert.ok(first.includes(JSON.stringify({ action: "import", path })));
	assert.match(first, /sb refuses new todos/);
});

/** A main with one todo that hands over to a successor with the ledger; `onHandoff` runs as the handoff message reaches the successor, before boss_handover writes `handedOver`. */
async function handedOver(onHandoff?: (successor: Agent, path: string, file: string) => void, before?: (m: Agent) => void) {
	const moves = mkdtempSync(join(tmpdir(), "sb-carry-hmoves-"));
	world.herdr.onAgentStart = (pane) => {
		const a = world.agent({ id: `opened-${pane.pane_id}`, name: "main", pane: pane.pane_id, env: { STRAW_BOSS_ROLE: "main" } });
		attachLedger(a, moves);
		void a.start();
	};
	const m = world.agent({ id: "main-1", name: "box watch", pane: "wA:p1", tab: "wA:t1" });
	m.file = join(mkdtempSync(join(tmpdir(), "psb-carry-hs-")), "2026-12-02T00-00-00-000Z_main-1.jsonl");
	await m.start();
	await m.promote();
	m.entries.push({ customType: "todo/v1", data: { v: 1, sessionId: "main-1", nextId: 2, tasks: [{ id: 1, subject: "one", status: "pending" }] } });
	before?.(m);
	const handoff = join(mkdtempSync(join(tmpdir(), "psb-carry-hh-")), "handoff.md");
	writeFileSync(handoff, "# Handoff\n");
	const outbox = world.broker.outbox.bind(world.broker);
	world.broker.outbox = (from, request) => {
		const to = world.agents.find((a) => a.id === request.to);
		if (to && from.id === "main-1" && request.message.includes("opened this tab for you")) onHandoff?.(to, handoff.replace(/\.md$/, ".todos.json"), m.file!);
		outbox(from, request);
	};
	const result = await m.tool("boss_handover", { handoff, reason: "rotate" });
	return { m, result, path: handoff.replace(/\.md$/, ".todos.json"), successor: world.agents.find((a) => a.id === "opened-wA:p101")! };
}

test("a handover's successor owes the carry: a create is refused until it imports", async () => {
	const { successor, path } = await handedOver();
	assert.equal(readCarry(world.stateDir, successor.id)?.from, "main-1");
	assert.equal((await successor.call("todo", { action: "create", tasks: [{ subject: "x" }] })).isError, true);
	assert.equal((await successor.call("todo", { action: "import", path })).isError, false);
	assert.equal((await successor.call("todo", { action: "create", tasks: [{ subject: "x" }] })).isError, false);
});

test("G2: the first message names the predecessor's session file beside the handoff's list", async () => {
	const { m, n } = await rotated();
	assert.ok(told(n)[0]!.content.includes(JSON.stringify({ action: "import", session: m.file })));
});

test("G2: when the export fails, the first message names the session file's import alone, and the carry is still owed", async () => {
	const { m, n } = await rotated({ unwritable: true });
	const first = told(n)[0]!.content;
	assert.ok(first.includes(JSON.stringify({ action: "import", session: m.file })), first);
	assert.doesNotMatch(first, /"path"|recreate the todos/i);
	assert.equal(readCarry(world.stateDir, NEXT)?.todosPath, undefined);
	assert.equal((await n.call("todo", { action: "create", tasks: [{ subject: "x" }] })).isError, true);
	assert.equal((await n.call("todo", { action: "import", session: m.file })).isError, false);
	assert.equal((await n.call("todo", { action: "create", tasks: [{ subject: "x" }] })).isError, false);
});

test("G4: a main that handed over writes its capacity file with no open work and no snoozes", async () => {
	const { m } = await handedOver();
	await m.fire("turn_end");
	const cap = readCaps(capDir(join(world.stateDir, "board"))).find((c) => c.session === "main-1")!;
	assert.deepEqual([cap.open, cap.doing, cap.ready, cap.todos ?? [], cap.snoozes], [0, [], [], [], undefined]);
});

test("G5: the heir mark stands from the moment the successor's id is known, so its import before handedOver passes; it goes once handedOver is written", async () => {
	let seen: { heir?: string; handed?: unknown; imported?: Promise<{ isError: boolean }> } = {};
	const { m, successor } = await handedOver((to, path, file) => {
		seen = { heir: heirOf(world.stateDir, "main-1"), handed: (JSON.parse(readFileSync(recordPath(world.stateDir, file), "utf8")) as { handedOver?: unknown }).handedOver, imported: to.call("todo", { action: "import", path }) };
	});
	assert.equal(seen.heir, successor.id, "the mark names the successor before the handoff reaches it");
	assert.equal(seen.handed, undefined, "and handedOver is not written yet");
	assert.equal((await seen.imported!).isError, false, "the successor's import then passes");
	assert.ok((JSON.parse(readFileSync(recordPath(world.stateDir, m.file!), "utf8")) as { handedOver?: { to: string } }).handedOver?.to === successor.id);
	assert.equal(heirOf(world.stateDir, "main-1"), undefined, "the mark goes once handedOver is written");
});

test("G5: a handover whose open fails takes back the heir mark and the carry", async () => {
	world.broker.failing.add("opened-wA:p101");
	await assert.rejects(handedOver());
	assert.equal(heirOf(world.stateDir, "main-1"), undefined);
	assert.equal(readCarry(world.stateDir, "opened-wA:p101"), undefined);
});

test("a rotation keeps a pool claim: no claim is rewritten, the successor's import passes the fence, and its completion marks the item done", async () => {
	let item = "", key = "";
	const { n, path } = await rotated({ before: async (m, r) => {
		key = poolKey(r.sb).key;
		item = postItem(world.stateDir, { project: r.sb, task: { subject: "pooled" }, by: "boss", now: Date.now() }).id;
		const got = claimItem(world.stateDir, key, item, { by: m.id, now: Date.now() });
		assert.ok(!("refusal" in got));
		assert.equal((await m.call("todo", { action: "import", path: got.file, append: true })).isError, false);
	} });
	assert.equal(readItem(world.stateDir, key, item)!.claim!.by, "main-1", "the claim still names the predecessor");
	const imported = await n.call("todo", { action: "import", path });
	assert.equal(imported.isError, false, errorOf(imported));
	const pooled = (await n.call("todo", { action: "list" })).result.content[0]!.text!.match(/#(\d+) pooled/)![1]!;
	assert.equal((await n.call("todo", { action: "update", id: Number(pooled), status: "completed" })).isError, false);
	assert.equal(readItem(world.stateDir, key, item)!.state, "done", "the successor, the lineage head, finished the predecessor's claim");
});

test("what a main was asked about its claimed work, and each todo's age, go to the session that takes over: into a rotation's own entries, beside a handover's list", async () => {
	const at = Date.now() - 3600_000, asked = (m: Agent) => { const uid = (m.entries.filter((e) => e.customType === "todo/v1").at(-1)!.data as { tasks: { uid?: string }[] }).tasks[0]!.uid ?? "#1"; m.transcript.push({ type: "custom_message", customType: CLAIMS, details: { asked: { [uid]: 1 } }, timestamp: new Date(at).toISOString() } as never); return uid; };
	let uid = "";
	const { n } = await rotated({ before: async (m) => void (uid = asked(m)) });
	const { carried } = n.entries.find((e) => e.customType === CLAIMS)!.data as Mark;
	assert.deepEqual([carried!.from, carried!.last, carried!.rows[uid]!.asked, typeof carried!.rows[uid]!.since], ["main-1", at, at, "number"]);
	await world.stopAll(); world = new World();
	const { successor } = await handedOver(undefined, (m) => void (uid = asked(m)));
	const claims = readCarry(world.stateDir, successor.id)!.claims!;
	assert.deepEqual([claims.last, claims.rows[uid]!.asked], [at, at]);
	await successor.fireAll("before_agent_start", { prompt: "go", systemPromptOptions: { sections: {} } });
	assert.deepEqual(successor.entries.filter((e) => e.customType === CLAIMS).map((e) => (e.data as Mark).carried!.from), ["main-1"]);
});
