import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { forksDir, readForks } from "../src/fork.ts";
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
	for (const a of [tower, m]) Object.assign(a["ctx"] as object, { modelRegistry: { getAvailable: () => models.map(ref => ({ provider: ref.split("/")[0], id: ref.slice(ref.indexOf("/") + 1) })) } });
	world.herdr.onAgentStart = (pane, args) => {
		const at = args.indexOf("--session-id"), id = at < 0 ? "new-main" : args[at + 1]!;
		void world.agent({ id, pane: pane.pane_id, env: { STRAW_BOSS_ROLE: "main" } }).start();
	};
	return { tower, m, ledger, models };
}
function request(): Record<string, string> {
	const text = bare(world.broker.delivered.filter(x => x.to === "tower-wA" && x.message.includes("why=fork ")).at(-1)!.message);
	const args = JSON.parse(/boss_open_main (\{.*\})\./.exec(text)![1]!) as Record<string, string>;
	return { ...args, request: text };
}
const starts = () => world.herdr.commands("agent", "start");

test("boss_fork pins the model in the tower call, survives pickup and starts pi with the exact model and reserved id", async () => {
	const { m, tower } = await setup();
	const { id } = (await m.tool("boss_fork", { ...fork, model: astra })).details as { id: string };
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
		sent.push(q.args);
		return { ok: true, ...await runTool({ open, stateDir: world.stateDir, boardDir: join(world.stateDir, "board") } as unknown as ToolHost, "local", String(q.tool), q.args as Record<string, unknown>) };
	}, sessions);
	r.faux.setResponses([call("boss_open_main", { ...args, model: "faux/faux-2" }), call("boss_open_main", args), fauxAssistantMessage("done")]);
	await r.session.prompt("open the fork");
	assert.match(results(r.session)[0]!, /authenticated.*faux\/faux-1/);
	assert.deepEqual(sent, [args]);
	assert.deepEqual(starts().at(-1)!.slice(-4), ["--model", "faux/faux-1", "--session-id", args.fork]);
});
