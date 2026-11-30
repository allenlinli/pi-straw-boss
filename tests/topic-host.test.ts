import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createHost } from "../src/host/index.ts";
import { launchCwd, simpleApi } from "../src/host/surface.ts";
import { hostState } from "../src/host/state.ts";
import type { Kit } from "../src/state.ts";
import type { Topic } from "../src/topic.ts";
import { registerTopicGate } from "../src/topicgate.ts";
import { TOPIC_INPUT } from "../src/topicinput.ts";
import { fakePi } from "./host-fake.ts";
import { repos } from "./topic-fixture.ts";

// The topic gate on sb's real subagent path (docs/specs/2026-11-30-topic-mains.md): sb's host (surface.ts, over the real Maestro engine) asks the main's gate in the subagent tool's execute, after pi checked
// the call and before Maestro sees it. A worker outside the topic is refused there; a scout reaches Maestro; `topicOverride` is in the launch schema and goes no further than the gate.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The main's side of the gate on the same pi: its topic is pi-straw-boss, and the branch holds the boss's words. */
function gate(pi: Kit["pi"], cwd: string, topic: Topic) {
	const kit = { pi, cfg: { now: Date.now, cwd: () => cwd }, s: { ownName: "sb main" }, me: () => "main-1", guiDir: mkdtempSync(join(tmpdir(), "sb-gate-")), tell: () => {}, role: () => "main" } as unknown as Kit;
	registerTopicGate(kit, { topic: () => topic });
	return kit;
}

test("through sb's host and the real Maestro engine: a worker outside the topic is refused before Maestro, a scout gets past the surface, and topicOverride is offered on the launch", async () => {
	const r = repos(), f = fakePi(`${ROOT}src/host/index.ts`);
	Object.assign(f.ctx, { cwd: r.wt });
	gate(f.pi, r.wt, { v: 1, session: "main-1", name: "sb", scope: "sb", repos: [r.sb], by: "tower", at: 1 });
	createHost({ choice: () => ({ host: "sb", from: "default" }), root: ROOT })(f.pi);
	await f.emit("session_start");
	assert.equal(hostState()?.state, "active");
	const subagent = f.tools.findLast((t) => t.name === "subagent")!.tool!;
	assert.ok(Object.keys((subagent.parameters as { properties: object }).properties).includes("topicOverride"));
	await assert.rejects(Promise.resolve().then(() => subagent.execute("c1", { name: "fix", task: "fix ttt", agent: "worker", cwd: r.ttt }, undefined, undefined, f.ctx)), (e: Error) => {
		assert.match(e.message, /^sb: outside this main's topic\. Topic «sb» covers pi-straw-boss; this worker subagent works in ttt/);
		assert.match(e.message, /call_tower \{"why":"route","route":"[^"]*\/ttt"/);
		return true;
	});
	const scout = (await subagent.execute("c2", { name: "look", task: "read ttt", agent: "scout", cwd: r.ttt }, undefined, undefined, f.ctx)) as { content: { text: string }[] };
	assert.match(scout.content[0]!.text, /herdr|session file/i, "Maestro answered: the call got past the gate");
});

test("the surface hands Maestro the launch without topicOverride, after the gate let it through on the boss's words", async () => {
	const r = repos(), f = fakePi(`${ROOT}src/host/index.ts`);
	Object.assign(f.ctx, { cwd: r.wt });
	gate(f.pi, r.wt, { v: 1, session: "main-1", name: "sb", scope: "sb", repos: [r.sb], by: "tower", at: 1 });
	Object.assign(f.ctx.sessionManager, { getBranch: () => [{ type: "custom", customType: TOPIC_INPUT, data: { session: f.ctx.sessionManager.getSessionId(), text: "ttt 的修正就在這裡做" } }] });
	await f.emit("session_start");
	const seen: Record<string, unknown>[] = [];
	const api = simpleApi(f.pi, { persistentRole: () => false });
	api.registerTool({ name: "subagent", label: "subagent", description: "x", parameters: { type: "object", properties: { name: {}, task: {}, agent: {}, cwd: {} } }, execute: async (_id: string, params: Record<string, unknown>) => (seen.push(params), { content: [{ type: "text", text: "launched" }], details: undefined }) } as unknown as ToolDefinition);
	const tool = f.tools.findLast((t) => t.name === "subagent")!.tool!;
	await assert.rejects(Promise.resolve().then(() => tool.execute("c1", { name: "x", task: "t", agent: "worker", cwd: r.ttt, topicOverride: "the boss said so" }, undefined, undefined, f.ctx)), /not in any of the boss's messages/);
	const ok = (await tool.execute("c2", { name: "x", task: "t", agent: "worker", cwd: r.ttt, topicOverride: "ttt 的修正就在這裡做" }, undefined, undefined, f.ctx)) as { content: { text: string }[] };
	assert.equal(ok.content[0]!.text, "launched");
	assert.deepEqual(seen, [{ name: "x", task: "t", agent: "worker", cwd: r.ttt }], "only the passed launch reached the engine, and without the override");
});

// F007: the gate judges the folder the child really starts in: a role's own cwd when the call gives none, and a resume's session file's folder, judged again under the topic of now.
test("a launch with no cwd is judged in its role's folder, and a resume in the folder its session file names", async () => {
	const r = repos(), f = fakePi(`${ROOT}src/host/index.ts`);
	Object.assign(f.ctx, { cwd: r.wt });
	gate(f.pi, r.wt, { v: 1, session: "main-1", name: "sb", scope: "sb", repos: [r.sb], by: "tower", at: 1 });
	const seen: string[] = [];
	const api = simpleApi(f.pi, { persistentRole: () => false, roleCwd: (agent) => (agent === "ttt-builder" ? r.ttt : undefined) });
	const engine = (name: string, props: string[]) => api.registerTool({ name, label: name, description: "x", parameters: { type: "object", properties: Object.fromEntries(props.map((p) => [p, {}])) }, execute: async () => (seen.push(name), { content: [{ type: "text", text: "ok" }], details: undefined }) } as unknown as ToolDefinition);
	engine("subagent", ["name", "task", "agent", "cwd"]);
	engine("subagent_resume", ["sessionPath", "message"]);
	const launch = f.tools.findLast((t) => t.name === "subagent")!.tool!, resume = f.tools.findLast((t) => t.name === "subagent_resume")!.tool!;
	await assert.rejects(Promise.resolve().then(() => launch.execute("c1", { name: "b", task: "t", agent: "ttt-builder" }, undefined, undefined, f.ctx)), /this ttt-builder subagent works in ttt/);
	await launch.execute("c2", { name: "w", task: "t", agent: "worker" }, undefined, undefined, f.ctx);
	const file = join(mkdtempSync(join(tmpdir(), "sb-resume-")), "child.jsonl");
	writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: r.ttt })}\n`);
	await assert.rejects(Promise.resolve().then(() => resume.execute("c3", { sessionPath: file, message: "go on" }, undefined, undefined, f.ctx)), /this resumed subagent works in ttt/);
	writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: r.wt })}\n`);
	await resume.execute("c4", { sessionPath: file, message: "go on" }, undefined, undefined, f.ctx);
	assert.deepEqual(seen, ["subagent", "subagent_resume"], "only the launch and the resume inside the topic reached the engine");
	assert.equal(launchCwd({ cwd: "x" }, r.ttt, "/p"), resolve(process.cwd(), "x"), "a call's relative cwd is read against the folder pi started in, as Maestro reads it");
	assert.equal(launchCwd({}, undefined, "/p"), "/p");
});

// F007 (P2): one rule with Maestro's: an empty call cwd is the parent's folder (not the role's), and a relative role cwd is read in pi's agent folder, its ~ expanded.
test("the launch folder follows Maestro's rule: an empty cwd is the parent's, a role's relative cwd is in the agent folder", () => {
	assert.equal(launchCwd({ cwd: "" }, "/role/dir", "/parent"), "/parent", "an empty cwd is given: the role's is not used");
	assert.equal(launchCwd({}, "/role/dir", "/parent"), "/role/dir");
	assert.equal(launchCwd({}, "work/x", "/parent", () => "/agent"), "/agent/work/x");
	const was = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = "~/agent-here";
	try { assert.equal(launchCwd({}, "work/x", "/parent"), join(homedir(), "agent-here", "work", "x"), "the agent folder's ~ is expanded, as pi's getAgentDir does"); }
	finally { if (was === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = was; }
});
