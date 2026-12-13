import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { forksDir, readForks } from "../src/fork.ts";
import { closeoutPath, writeCloseout } from "../src/closeout.ts";
import { readTopic, topicsDir, writeTopic } from "../src/topic.ts";
import { opener } from "../src/opener.ts";
import { type Dispatched, newDispatch, returnedNotice, withGiveBack } from "../src/pool/dispatch.ts";
import { findItem, newUid, poolKey, postItemOnce } from "../src/pool/store.ts";
import { runTool, type ToolHost } from "../src/server/runtools.ts";
import { bare, World } from "./fakes.ts";
import { attachLedger } from "./ledger-fake.ts";
import { call, results, rig, scratchRoot } from "./run-rig.ts";

const astra = "openai-codex/gpt-6.3-astra", typo = "openai-codex/gpt-6.3-asrta";
const fork = { ids: [1], topic: { name: "review", scope: "review the handoff" }, why: "independent review" };
const sessions: AgentSession[] = [];
let world = new World();
afterEach(async () => {
	for (const s of sessions.splice(0)) s.dispose();
	await world.stopAll();
	world = new World();
});
async function setup() {
	const tower = world.tower("tower-wA", "wA:t7", "wA:p7"), m = world.agent({ id: "source", pane: "wA:p1", tab: "wA:t1" });
	const ledger = attachLedger(m, world.stateDir);
	m.cwd = world.stateDir;
	await tower.start(); await m.start(); await m.promote(); await m.run();
	await m.tool("todo", { action: "create", subject: "review" });
	const models = ["faux/faux-1", "other/nested/chat", astra, ...Array.from({ length: 8 }, (_, i) => `openai-codex/a${i}`)];
	const states: unknown[] = [];
	const registry = {
		getAvailable: () => models.map(ref => ({ provider: ref.split("/")[0], id: ref.slice(ref.indexOf("/") + 1), reasoning: ref === astra })),
		find: (provider: string, id: string) => registry.getAvailable().find(m => m.provider === provider && m.id === id),
		hasConfiguredAuth: (_model: { provider: string }) => true,
		findOfType: () => ({ provider: "typesafe", id: "jev-latest" }), getProviderAuthStatus: () => ({ configured: true }),
		classify: async (_model: unknown, { state }: { state: unknown }) => {
			states.push(state);
			return { stopReason: "stop", answers: { pick: { type: "choice", choice: "c0", probabilities: { c0: 0.86, none: 0.14 } } } };
		},
	};
	for (const a of [tower, m]) Object.assign(a["ctx"] as object, { modelRegistry: registry });
	world.herdr.workspaces[0]!.worktree = { checkout_path: world.stateDir };
	world.herdr.onAgentStart = (pane, args) => {
		const at = args.indexOf("--session-id"), id = at < 0 ? "new-main" : args[at + 1]!;
		void world.agent({ id, pane: pane.pane_id, env: { STRAW_BOSS_ROLE: "main" } }).start();
	};
	return { tower, m, ledger, models, states, registry };
}
function request(): Record<string, string> {
	const text = bare(world.broker.delivered.filter(x => x.to === "tower-wA" && x.message.includes("why=fork ")).at(-1)!.message);
	const args = JSON.parse(/boss_open_main (\{.*\})\./.exec(text)![1]!) as Record<string, string>;
	return { ...args, request: text };
}
const starts = () => world.herdr.commands("agent", "start");

function configure(result: unknown, kinds = ["coordinator"], dir = world.stateDir) {
	mkdirSync(join(dir, ".pi"), { recursive: true });
	writeFileSync(join(dir, ".pi", "jev-picks.json"), JSON.stringify({ mainModel: { criteria: { sb: { description: "Develop sb", kinds, result } } } }));
}
const sbTopic = () => ({ name: "sb", scope: "develop the agent toolchain", repos: [world.stateDir] });
const openSb = () => ({ sender: "source", request: "PRIVATE request", topic: sbTopic() });
const fixed = ["--model", astra, "--thinking", "medium", "--jev-thinking", "off"];

test("a resident tower picks from the new checkout, sends only topic, kind and sender, and pins a fixed level", async () => {
	const { tower, m, states } = await setup();
	configure({ model: astra, thinking: "medium" });
	await tower.tool("boss_open_main", openSb());
	assert.deepEqual(states, [{ topic: sbTopic(), kind: "coordinator", sender: { name: m.name, kind: "coordinator" } }]);
	assert.deepEqual(starts().at(-1)!.slice(-6), fixed);
});

const line = `model: sb → ${astra} · medium (Jev 0.86)`;
function checkLine(reply: { content: readonly unknown[]; details?: unknown }, expected: string) {
	const text = (reply.content[0] as { text: string }).text;
	assert.ok(text.split("\n").includes(expected), text);
	const message = world.broker.delivered.findLast(x => x.to === (reply.details as { main: string }).main && x.message.includes("Request, verbatim:"))!.message;
	assert.ok(message.includes(`\n${expected}\nRequest, verbatim:\n`), message);
}
for (const [name, expected] of [["jev", line], ["given", `model: ${astra} (given)`], ["empty", "model: pi default (no categories)"], ["unsure", "model: pi default (Jev unsure: sb 0.48 < 0.5)"]] as const) {
	test(`open result and first prompt explain the ${name} choice`, async () => {
		const { tower, registry } = await setup();
		if (name !== "empty") configure({ model: astra, thinking: "medium" });
		if (name === "unsure") registry.classify = async () => ({ stopReason: "stop", answers: { pick: { type: "choice", choice: "c0", probabilities: { c0: 0.48, none: 0.32 } } } });
		checkLine(await tower.tool("boss_open_main", { ...openSb(), ...(name === "given" && { model: astra }) }), expected);
	});
}

test("board list, query and detail show the topic model without changing the name", async () => {
	const { tower, m } = await setup();
	writeTopic(topicsDir(world.stateDir), { v: 1, session: m.id, ...sbTopic(), by: "tower", at: Date.now(), pick: { by: "jev", model: astra, thinking: "medium", key: "sb" } });
	for (const level of ["list", "query", "detail"]) {
		const r = await tower.tool("board_read", { scope: "local", level, ...(level !== "list" && { name: m.id }) });
		const row = JSON.parse((r.content[0] as { text: string }).text).local.find((x: { session: string }) => x.session === m.id);
		assert.equal(row.model, `${astra}·medium (sb)`);
	}
});

test("sb_doctor names the broken mainModel key and file without classifying", async () => {
	const { m, states } = await setup();
	configure({ model: "missing-provider" });
	const result = await m.tool("sb_doctor", {});
	assert.match(JSON.stringify(result.content), /jev-picks.json: mainModel.criteria.sb.result/);
	assert.deepEqual(states, []);
});

test("sb_doctor warns about unknown refs without treating unauthenticated or out-of-scope models as typos", async () => {
	const { m, registry, states } = await setup();
	registry.hasConfiguredAuth = () => false;
	Object.assign(m["ctx"] as object, { scopedModels: [{ model: registry.find("faux", "faux-1") }] });
	configure({ model: [astra, "faux/faux-1"] });
	assert.doesNotMatch(JSON.stringify((await m.tool("sb_doctor", {})).content), /mainModel:/);
	configure({ model: [astra, typo] });
	assert.match(JSON.stringify((await m.tool("sb_doctor", {})).content), /Warning: .*jev-picks.json: mainModel.criteria.sb.result.*asrta is not in the model registry/);
	writeFileSync(join(world.stateDir, ".pi", "jev-picks.json"), JSON.stringify({ mainModel: { fallback: { model: typo } } }));
	assert.match(JSON.stringify((await m.tool("sb_doctor", {})).content), /Warning: .*mainModel.fallback.*asrta is not in the model registry/);
	assert.deepEqual(states, []);
});

const pickOf = (session: string) => readTopic(topicsDir(world.stateDir), session)?.pick;
const bias = { instructions: "Prefer medium", criteria: { medium: "Most requests" } };
const auto = ["--model", astra, "--jev-thinking", JSON.stringify(bias)];

test("Jev skips unknown candidates once, and a retry keeps both choice and order", async () => {
	const { tower, m, models, states } = await setup();
	const candidates = [typo, astra, "other/nested/chat"];
	configure({ model: candidates });
	await m.tool("boss_fork", fork);
	const args = request(), id = args.fork!;
	checkLine(await tower.tool("boss_open_main", args), `model: sb → ${astra} (Jev 0.86; skipped ${typo} is not in the model registry)`);
	const before = pickOf(id);
	assert.deepEqual(before?.candidates, candidates);
	assert.equal(before?.model, astra);
	const first = world.agents.find(a => a.id === id)!;
	await first.stop();
	world.herdr.panes = world.herdr.panes.filter(p => p.pane_id !== first.pane);
	models.splice(models.indexOf(astra), 1, typo);
	checkLine(await tower.tool("boss_open_main", args), `model: sb → ${astra} (recorded)`);
	assert.deepEqual(starts().map(a => a.slice(-4)), Array(2).fill(["--model", astra, "--session-id", id]));
	assert.deepEqual(pickOf(id), before);
	assert.equal(states.length, 1);
});

test("the subagent registry auth check can rule out a model still in the snapshot", async () => {
	const { tower, registry } = await setup();
	registry.hasConfiguredAuth = model => model.provider !== "openai-codex";
	configure({ model: [astra, "other/nested/chat"] });
	checkLine(await tower.tool("boss_open_main", openSb()), `model: sb → other/nested/chat (Jev 0.86; skipped ${astra} has no configured authentication)`);
	assert.deepEqual(starts().at(-1)!.slice(-2), ["--model", "other/nested/chat"]);
});

test("an out-of-scope model is distinguished from a missing credential", async () => {
	const { tower, registry } = await setup();
	Object.assign(tower["ctx"] as object, { scopedModels: [{ model: registry.find("other", "nested/chat") }] });
	configure({ model: [astra, "other/nested/chat"] });
	checkLine(await tower.tool("boss_open_main", openSb()), `model: sb → other/nested/chat (Jev 0.86; skipped ${astra} is not in this session's enabledModels / --models)`);
});

test("a model without reasoning cannot take a pick's requested effort", async () => {
	const { tower } = await setup();
	configure({ model: ["faux/faux-1", astra], thinking: "medium" });
	checkLine(await tower.tool("boss_open_main", openSb()), `model: sb → ${astra} · medium (Jev 0.86; skipped faux/faux-1 does not support reasoning)`);
	assert.deepEqual(starts().at(-1)!.slice(-6), fixed);
});

test("fallback lists choose the first usable model without classifying", async () => {
	const { tower, states } = await setup();
	mkdirSync(join(world.stateDir, ".pi"), { recursive: true });
	writeFileSync(join(world.stateDir, ".pi", "jev-picks.json"), JSON.stringify({ mainModel: { fallback: { model: [typo, astra, "other/nested/chat"], thinking: "medium" } } }));
	checkLine(await tower.tool("boss_open_main", openSb()), `model: ${astra} · medium (no categories; skipped ${typo} is not in the model registry)`);
	assert.deepEqual(starts().at(-1)!.slice(-6), fixed);
	assert.deepEqual(states, []);
});

for (const model of [typo, [typo, "missing/b"]]) test(`no usable ${JSON.stringify(model)} leaves pi's defaults and explains why`, async () => {
	const { tower } = await setup();
	configure({ model, thinkingBias: bias });
	const candidates = [model].flat();
	checkLine(await tower.tool("boss_open_main", openSb()), `model: sb → pi default (Jev 0.86; skipped ${candidates.map(ref => `${ref} is not in the model registry`).join(", ")})`);
	assert.ok(!starts().at(-1)!.some(arg => ["--model", "--thinking", "--jev-thinking"].includes(arg)));
	assert.deepEqual(pickOf("new-main")?.candidates, candidates);
});

test("a dead fork pane reopens with its recorded bias, even after a topic edit and a config change; a fresh topic picks again", async () => {
	const { tower, m, states } = await setup();
	configure({ model: astra, thinkingBias: bias });
	await m.tool("boss_fork", fork);
	const args = request(), id = args.fork!;
	await tower.tool("boss_open_main", args);
	await tower.tool("tower_topic", { main: id, scope: "revised scope", why: "clarify" });
	const before = pickOf(id), first = world.agents.find(a => a.id === id)!;
	await first.stop();
	world.herdr.panes = world.herdr.panes.filter(p => p.pane_id !== first.pane);
	configure({ model: "faux/faux-1" });
	checkLine(await tower.tool("boss_open_main", args), `model: sb → ${astra} · auto (recorded)`);
	assert.deepEqual(starts().map(a => a.slice(-6)), [[...auto, "--session-id", id], [...auto, "--session-id", id]]);
	assert.equal(states.length, 1);
	assert.equal(before?.by, "jev");
	assert.equal(before?.key, "sb");
	assert.equal(before?.probability, 0.86);
	assert.match(before!.reason!, /sb .*0\.86/);
	assert.match(before!.configRev!, /^[0-9a-f]{64}$/);
	assert.deepEqual(pickOf(id), before);
	await tower.tool("boss_open_main", openSb());
	assert.equal(states.length, 2);
	assert.deepEqual(starts().at(-1)!.slice(-2), ["--model", "faux/faux-1"]);
});

test("a reserved fork retries a failed start with its original pick, without reading the now broken config", async () => {
	const { tower, m, states } = await setup();
	configure({ model: astra, thinking: "medium" });
	await m.tool("boss_fork", fork);
	const args = request(), start = world.herdr.onAgentStart;
	world.herdr.onAgentStart = () => { throw new Error("forced launch failure"); };
	await assert.rejects(tower.tool("boss_open_main", args), /forced launch failure/);
	world.herdr.onAgentStart = start;
	configure({ model: [] });
	await tower.tool("boss_open_main", args);
	assert.equal(states.length, 1);
	assert.deepEqual(starts().at(-1)!.slice(-8), [...fixed, "--session-id", args.fork]);
	assert.equal(pickOf(args.fork!)?.by, "jev");
});

test("the no-flags fallback survives a failed handoff and a retry", async () => {
	const { tower, m, states } = await setup();
	await m.tool("boss_fork", fork);
	const args = request();
	world.broker.failing.add(args.fork!);
	await assert.rejects(tower.tool("boss_open_main", args), /did not take the handoff/);
	await world.agents.find(a => a.id === args.fork)!.stop();
	world.broker.failing.clear();
	configure({ model: astra });
	await tower.tool("boss_open_main", args);
	assert.equal(states.length, 0);
	assert.equal(starts().length, 2);
	assert.ok(!starts().flat().includes("--model"));
	assert.equal(pickOf(args.fork!)?.by, "fallback");
});

test("boss_handover launches the successor on the given model before inheriting the same record", async () => {
	const { tower, states } = await setup();
	await tower.tool("boss_open_main", { ...openSb(), model: astra, thinking: "medium" });
	const old = world.agents.find(a => a.id === "new-main")!, handoff = join(world.stateDir, "handoff.md");
	configure({ model: "faux/faux-1" });
	writeFileSync(handoff, "take over");
	world.autoMains({}, () => "successor");
	await old.tool("boss_handover", { handoff, reason: "rotate" });
	assert.deepEqual(starts().at(-1)!.slice(-6), fixed);
	assert.equal(pickOf(old.id)?.by, "given");
	assert.deepEqual(pickOf("successor"), pickOf(old.id));
	assert.deepEqual(states, []);
});

test("an adopter inherits the closed main's pick without classifying the new topic", async () => {
	const { tower, states } = await setup(), id = "c1053d00-0000-4000-8000-000000000001";
	const file = join(world.stateDir, `2026-12-01T00-00-00-000Z_${id}.jsonl`);
	writeCloseout(closeoutPath(world.stateDir, file), { v: 1, at: Date.now(), step: "closed", main: { session: id, file, name: "api work", workspace: "wA", cwd: world.stateDir }, role: { role: "main", pane: "wA:p40", tab: "wA:t40", workspace: "wA", file, at: 1 }, lineage: [file], runs: [{ id: "r1", name: "worker", session: "/x.jsonl", state: "tracked", outcome: "cancelled" }] });
	const pick = { by: "jev" as const, model: astra, thinkingBias: bias, probability: 0.9, reason: "sb (Jev 0.90)" };
	writeTopic(topicsDir(world.stateDir), { v: 1, session: id, ...sbTopic(), by: "tower", at: Date.now(), pick });
	configure({ model: "faux/faux-1" });
	const opened = await tower.tool("boss_open_main", { ...openSb(), sender: id, adopt: id, model: "faux/faux-1" });
	checkLine(opened, `model: ${astra} · auto (recorded; given faux/faux-1 ignored)`);
	const main = (opened.details as { main: string }).main;
	assert.deepEqual(starts().at(-1)!.slice(-6), [...auto, "--session-id", main]);
	assert.deepEqual(pickOf(main), pick);
	assert.deepEqual(states, []);
});

test("an unavailable classifier leaves the new main on pi defaults", async () => {
	const { tower, registry } = await setup();
	configure({ model: astra, thinking: "medium" });
	let calls = 0;
	registry.classify = async () => { calls++; throw new Error("429"); };
	await tower.tool("boss_open_main", openSb());
	assert.equal(calls, 1);
	assert.ok(!starts().at(-1)!.some(arg => ["--model", "--thinking", "--jev-thinking"].includes(arg)));
});

test("a standing category can bias automatic thinking without turning it off", async () => {
	const { tower, states } = await setup();
	const thinkingBias = { instructions: "Prefer medium", criteria: { medium: "Most requests" } };
	configure({ model: astra, thinkingBias }, ["standing"]);
	await tower.tool("boss_open_main", { ...openSb(), duty: "standing" });
	assert.equal((states[0] as { kind: string })?.kind, "standing");
	assert.deepEqual(starts().at(-1)!.slice(-4), ["--model", astra, "--jev-thinking", JSON.stringify(thinkingBias)]);
});

test("role opens never classify, ineligible criteria fall back to pi defaults", async () => {
	const { tower, states } = await setup();
	configure({ model: astra });
	for (const role of ["train", "integrator", "worker"]) await assert.rejects(tower.tool("boss_open_main", { sender: "source", request: "bad manifest", role }));
	await tower.tool("boss_open_main", { ...openSb(), duty: "standing" });
	assert.deepEqual(states, []);
	assert.ok(!starts().at(-1)!.some(arg => ["--model", "--thinking", "--jev-thinking"].includes(arg)));
});

test("invalid config refuses before opening; explicit model wins with a one-line warning, never classifies", async () => {
	const { tower, states } = await setup();
	const invalid = [[], [astra, "other/nested/chat", astra], "astra", [astra, ""], [null], [[astra]], [astra, "a/"], ["a//b"], ["a/b c"], [`${astra},a/b`], ["a/*"]];
	for (const result of [...invalid.map(model => ({ model })), { model: astra, thinking: "extreme" }, { thinking: "high" }, { model: astra, think: "low" }, { model: astra, thinkingBias: {} }]) {
		configure(result);
		await assert.rejects(tower.tool("boss_open_main", openSb()), /jev-picks.json: mainModel.criteria.sb.result/);
	}
	assert.equal(starts().length, 0);
	configure({ model: [] });
	const reply = await tower.tool("boss_open_main", { ...openSb(), model: astra, thinking: "medium" });
	assert.match(JSON.stringify(reply.content), /Warning: .*jev-picks.json.*provider\/model-id/);
	assert.deepEqual(starts().at(-1)!.slice(-6), fixed);
	assert.deepEqual(states, []);
});

test("explicit thinking needs a suitable explicit model, and a fork keeps it on pickup", async () => {
	const { tower, m, states } = await setup();
	for (const fields of [{ thinking: "high" }, { model: astra, thinking: "auto" }, { model: "faux/faux-1", thinking: "low" }]) {
		await assert.rejects(m.tool("boss_fork", { ...fork, ...fields }), /thinking/i);
		await assert.rejects(tower.tool("boss_open_main", { ...openSb(), ...fields }), /thinking/i);
	}
	await m.tool("boss_fork", { ...fork, model: astra, thinking: "medium" });
	await m.tool("boss_fork", fork);
	assert.equal(request().thinking, "medium");
	await assert.rejects(m.tool("boss_fork", { ...fork, model: astra, thinking: "low" }), /medium/);
	await assert.rejects(tower.tool("boss_open_main", { ...request(), thinking: "low" }), /medium/);
	await tower.tool("boss_open_main", request());
	assert.deepEqual(starts().at(-1)!.slice(-8, -2), fixed);
	assert.deepEqual(states, []);
});

test("boss_fork pins the model in the tower call, survives pickup and starts pi with the exact model and reserved id", async () => {
	const { m, tower } = await setup();
	const answer = await m.tool("boss_fork", { ...fork, model: astra });
	const { id } = answer.details as { id: string };
	assert.ok(JSON.stringify(answer.content).includes(`model: ${astra} (given)`));
	assert.equal(request().model, astra);
	await m.tool("boss_fork", fork);
	const args = request();
	assert.equal(args.model, astra);
	await tower.tool("boss_open_main", args);
	assert.deepEqual(starts().at(-1)!.slice(-4), ["--model", astra, "--session-id", id]);
});

test("a tower cannot omit or replace a fork's pin and a retry cannot change it", async () => {
	const { m, tower } = await setup();
	await m.tool("boss_fork", { ...fork, model: astra });
	const { model: _model, ...args } = request();
	await assert.rejects(tower.tool("boss_open_main", args), /openai-codex\/gpt-6.3-astra/);
	await assert.rejects(tower.tool("boss_open_main", { ...args, model: "faux/faux-1" }), /openai-codex\/gpt-6.3-astra/);
	await assert.rejects(m.tool("boss_fork", { ...fork, model: "faux/faux-1" }), /openai-codex\/gpt-6.3-astra/);
	assert.equal(starts().length, 0);
});

test("unknown or partial models suggest authenticated IDs before a fork moves anything or a tower opens a tab", async () => {
	const { m, tower, ledger } = await setup();
	for (const model of [typo, "astra", "", "task:docs", `${astra},faux/faux-1`]) {
		await assert.rejects(m.tool("boss_fork", { ...fork, model }), /authenticated/i);
		await assert.rejects(tower.tool("boss_open_main", { request: "review", sender: m.id, model }), /authenticated/i);
	}
	await assert.rejects(m.tool("boss_fork", { ...fork, model: typo }), /openai-codex\/gpt-6.3-astra/);
	assert.deepEqual(readForks(forksDir(world.stateDir), Date.now()), []);
	assert.equal(ledger.state.tasks[0]!.status, "pending");
	assert.equal(starts().length, 0);
});

test("a pi tower checks availability again at open, even for a fork", async () => {
	const { m, tower, models } = await setup();
	await m.tool("boss_fork", { ...fork, model: astra });
	models.splice(models.indexOf(astra), 1);
	await assert.rejects(tower.tool("boss_open_main", { ...request(), model: astra }), /authenticated/i);
	assert.equal(starts().length, 0);
});

test("no model leaves the fork and pi's default launch unchanged", async () => {
	const { m, tower } = await setup();
	await m.tool("boss_fork", fork);
	assert.ok(!("model" in request()));
	await tower.tool("boss_open_main", request());
	assert.ok(!starts().at(-1)!.includes("--model"));
});

test("RV-F001: a failed dispatch without handover pins every retry in the same round", async () => {
	const { m, tower } = await setup(), { project } = poolKey(world.stateDir);
	const { id } = postItemOnce(world.stateDir, newDispatch({ event: "review", requester: { id: m.id }, tower: tower.id, body: "review", cwd: project, project, now: Date.now(), uid: newUid() })).item;
	const input = { pool: id, sender: m.id, request: "review" }, start = world.herdr.onAgentStart;
	world.herdr.onAgentStart = () => { throw new Error("forced launch failure"); };
	await assert.rejects(tower.tool("boss_open_main", { ...input, model: astra }), /forced launch failure/);
	world.herdr.onAgentStart = start;
	const returned = findItem(world.stateDir, id)!.item as Dispatched;
	assert.equal(returned.dispatch.handed, undefined);
	assert.equal(returned.dispatch.returned?.why, "the open failed");
	for (const pi of [false, true]) assert.ok(returnedNotice(returned, pi).includes(`"model":"${astra}"`), returnedNotice(returned, pi));
	assert.ok(!returnedNotice(withGiveBack(returned, Date.now(), "new round")).includes(astra));
	await assert.rejects(tower.tool("boss_open_main", input), /openai-codex\/gpt-6.3-astra/);
	await assert.rejects(tower.tool("boss_open_main", { ...input, model: "faux/faux-1" }), /openai-codex\/gpt-6.3-astra/);
	assert.equal(starts().length, 1, "neither mismatch reached Herdr");
	const opened = await tower.tool("boss_open_main", { ...input, model: astra });
	assert.deepEqual(starts().at(-1)!.slice(-4), ["--model", astra, "--session-id", (opened.details as { main: string }).main]);
});

test("a tower run records the Jev result through run-tool, then reports recorded on a dead fork retry", async () => {
	const { m, registry, states } = await setup(), root = scratchRoot();
	world.stoppers.push(async () => rmSync(root, { recursive: true, force: true }));
	configure({ model: astra, thinking: "medium" });
	await m.tool("boss_fork", fork);
	const args = request(), sent: unknown[] = [], logs: unknown[] = [];
	const open = opener({ run: world.herdr.runFor("wA:p7"), sleep: async () => new Promise<void>(resolve => setImmediate(resolve)), workspaceId: "wA", cwd: world.stateDir, sessions: () => world.broker.sessionList() as never,
		send: async () => ({ status: "sent" }), tower: () => ({ id: "tower-wA", name: "tower" }), stateDir: world.stateDir });
	const host = { open, log: (_event: string, facts: unknown) => logs.push(facts), stateDir: world.stateDir, boardDir: join(world.stateDir, "board"), who: { workspace: "wA" }, reach: { read: async () => ({ sessions: await world.broker.sessionList(), ps: world.herdr.panes }) } } as unknown as ToolHost;
	const r = await rig(root, async q => {
		if (q.cmd === "claim") return { ok: true, token: "TOKEN", kind: "local", run: "RUN", workspace: "wA", identity: "sb-tower-wa", label: "Alpha", brief: "test" };
		if (q.cmd !== "run-tool") return { ok: true };
		if (q.tool === "boss_open_main") sent.push(q.args);
		const answer = await runTool(host, "local", String(q.tool), q.args as Record<string, unknown>);
		if (q.tool === "boss_open_main" && sent.length === 1) {
			const first = world.agents.find(a => a.id === args.fork)!;
			await first.stop();
			world.herdr.panes = world.herdr.panes.filter(p => p.pane_id !== first.pane);
			configure({ model: "faux/faux-1" });
		}
		return { ok: true, ...answer };
	}, sessions, { register: pi => pi.on("session_start", (_event, ctx) => { Object.assign(ctx.modelRegistry, registry); }) });
	r.faux.setResponses([call("boss_open_main", args), call("boss_open_main", args), fauxAssistantMessage("done")]);
	await r.session.prompt("open, then retry");
	assert.equal(starts().length, 2, JSON.stringify(results(r.session)));
	assert.equal(states.length, 1);
	assert.deepEqual((sent[1] as { pick: unknown }).pick, { by: "recorded" });
	for (const expected of [line, `model: sb → ${astra} · medium (recorded)`]) {
		assert.ok(JSON.stringify(logs).includes(expected), JSON.stringify(logs));
		assert.ok(results(r.session).some(text => text.split("\n").includes(expected)));
	}
	assert.deepEqual(pickOf(args.fork!), { ...expectedPick(sent[0]), model: astra, thinking: "medium" });
	assert.deepEqual(starts().at(-1)!.slice(-8), [...fixed, "--session-id", args.fork]);
});

test("a real pi tower run refuses an unknown model before dispatch and carries a fork's pin through run-tool to Herdr", async () => {
	const { m } = await setup();
	await m.tool("boss_fork", { ...fork, model: "faux/faux-1" });
	const args = request(), sent: unknown[] = [], root = scratchRoot();
	world.stoppers.push(async () => rmSync(root, { recursive: true, force: true }));
	const open = opener({ run: world.herdr.runFor("wA:p7"), sleep: async () => new Promise<void>(resolve => setImmediate(resolve)), workspaceId: "wA", cwd: world.stateDir, sessions: () => world.broker.sessionList() as never,
		send: async () => ({ status: "sent" }), tower: () => ({ id: "tower-wA", name: "tower" }), stateDir: world.stateDir });
	const r = await rig(root, async q => {
		if (q.cmd === "claim") return { ok: true, token: "TOKEN", kind: "local", run: "RUN", workspace: "wA", identity: "sb-tower-wa", label: "Alpha", brief: "test" };
		if (q.cmd !== "run-tool") return { ok: true };
		if (q.tool === "main-open-facts") return { ok: true, details: { folder: world.stateDir, sender: { name: m.name, kind: "coordinator" } } };
		sent.push(q.args);
		return { ok: true, ...await runTool({ open, stateDir: world.stateDir, boardDir: join(world.stateDir, "board") } as unknown as ToolHost, "local", String(q.tool), q.args as Record<string, unknown>) };
	}, sessions);
	r.faux.setResponses([call("boss_open_main", { ...args, model: "faux/faux-2" }), call("boss_open_main", args), fauxAssistantMessage("done")]);
	await r.session.prompt("open the fork");
	assert.match(results(r.session)[0]!, /authenticated.*faux\/faux-1/);
	assert.deepEqual(sent, [args]);
	assert.deepEqual(starts().at(-1)!.slice(-4), ["--model", "faux/faux-1", "--session-id", args.fork]);
});

function expectedPick(call: unknown) {
	const { configRev } = (call as { pick: { configRev: string } }).pick;
	assert.match(configRev, /^[0-9a-f]{64}$/);
	return { by: "jev", key: "sb", probability: 0.86, reason: "sb (Jev 0.86)", configRev, candidates: [astra] };
}

test("a gated ally run approves the exact flags it sends, with only one pick and no local facts request", async () => {
	const { states, registry } = await setup(), root = scratchRoot(), approved: unknown[] = [], sent: unknown[] = [];
	world.stoppers.push(async () => rmSync(root, { recursive: true, force: true }));
	const peer = { device: "a".repeat(26), label: "Device", short: "aaaaaa", team: "1".repeat(32), teamName: "Team" };
	configure({ model: astra, thinking: "medium" }, ["coordinator"], join(root, "project"));
	const r = await rig(root, async q => {
		if (q.cmd === "claim") return { ok: true, token: "TOKEN", kind: "ally", peer, level: "reply", headless: true, run: "RUN", workspace: "wA", identity: "sb-tower-wa", label: "Alpha", brief: "test" };
		if (q.cmd === "run-approve") { approved.push(q.args); return { ok: true, approved: true }; }
		if (q.cmd === "run-tool") sent.push(q.args);
		return { ok: true, text: "opened" };
	}, sessions, { register: pi => pi.on("session_start", (_event, ctx) => { Object.assign(ctx.modelRegistry, registry); }) });
	const args = { request: "PRIVATE", sender: `link:${peer.device}` };
	r.faux.setResponses([call("boss_open_main", args), fauxAssistantMessage("done")]);
	await r.session.prompt("open");
	assert.deepEqual(approved, [{ ...args, model: astra, thinking: "medium", pick: expectedPick(approved[0]) }], JSON.stringify(results(r.session)));
	assert.deepEqual(sent, approved);
	assert.equal(states.length, 1);
});

test("a real pi tower run classifies before run-tool and refuses bad settings unless model is given", async () => {
	const { states, registry } = await setup(), sent: unknown[] = [], root = scratchRoot();
	world.stoppers.push(async () => rmSync(root, { recursive: true, force: true }));
	configure({ model: astra, thinking: "medium" });
	const r = await rig(root, async q => {
		if (q.cmd === "claim") return { ok: true, token: "TOKEN", kind: "local", run: "RUN", workspace: "wA", identity: "sb-tower-wa", label: "Alpha", brief: "test" };
		if (q.cmd !== "run-tool") return { ok: true };
		if (q.tool === "main-open-facts") return { ok: true, details: { folder: world.stateDir, sender: { name: "agent", kind: "standing" } } };
		sent.push(q.args);
		configure({ model: [] });
		return { ok: true, text: "opened" };
	}, sessions, { register: pi => pi.on("session_start", (_event, ctx) => { Object.assign(ctx.modelRegistry, registry); }) });
	const open = (args: object) => call("boss_open_main", args as never);
	r.faux.setResponses([open(openSb()), open(openSb()), open({ ...openSb(), model: astra }), fauxAssistantMessage("done")]);
	await r.session.prompt("open");
	assert.deepEqual(states, [{ topic: sbTopic(), kind: "coordinator", sender: { name: "agent", kind: "standing" } }]);
	assert.deepEqual(sent, [{ ...openSb(), model: astra, thinking: "medium", pick: expectedPick(sent[0]) }, { ...openSb(), model: astra }]);
	assert.match(results(r.session)[1]!, /jev-picks.json/);
	assert.match(results(r.session)[2]!, /^opened\nWarning: [^\n]+jev-picks.json[^\n]+$/);
});
