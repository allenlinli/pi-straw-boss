import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createHost } from "../src/host/index.ts";
import { simpleApi } from "../src/host/surface.ts";
import { hostState } from "../src/host/state.ts";
import type { Kit } from "../src/state.ts";
import type { Topic } from "../src/topic.ts";
import { registerTopicGate } from "../src/topicgate.ts";
import { fakePi } from "./host-fake.ts";
import { repos } from "./topic-fixture.ts";

// The topic gate on sb's real subagent path (docs/specs/2026-11-30-topic-mains.md): sb's host (surface.ts, over the real Maestro engine) asks the main's gate in the subagent tool's execute, after pi checked
// the call and before Maestro sees it. A worker outside the topic is refused there; a scout reaches Maestro; `topicOverride` is in the launch schema and goes no further than the gate.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The main's side of the gate on the same pi: its topic is pi-straw-boss, and the branch holds the boss's words. */
function gate(pi: Kit["pi"], cwd: string, topic: Topic, boss: string[] = []) {
	const kit = { pi, cfg: { now: Date.now, cwd: () => cwd }, s: { branch: () => boss.map((text) => ({ type: "message", message: { role: "user", content: text } })), ownName: "sb main" }, me: () => "main-1", guiDir: mkdtempSync(join(tmpdir(), "sb-gate-")), tell: () => {}, role: () => "main" } as unknown as Kit;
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
	gate(f.pi, r.wt, { v: 1, session: "main-1", name: "sb", scope: "sb", repos: [r.sb], by: "tower", at: 1 }, ["ttt 的修正就在這裡做"]);
	const seen: Record<string, unknown>[] = [];
	const api = simpleApi(f.pi, { persistentRole: () => false });
	api.registerTool({ name: "subagent", label: "subagent", description: "x", parameters: { type: "object", properties: { name: {}, task: {}, agent: {}, cwd: {} } }, execute: async (_id: string, params: Record<string, unknown>) => (seen.push(params), { content: [{ type: "text", text: "launched" }], details: undefined }) } as unknown as ToolDefinition);
	const tool = f.tools.findLast((t) => t.name === "subagent")!.tool!;
	await assert.rejects(Promise.resolve().then(() => tool.execute("c1", { name: "x", task: "t", agent: "worker", cwd: r.ttt, topicOverride: "the boss said so" }, undefined, undefined, f.ctx)), /not in any of the boss's messages/);
	const ok = (await tool.execute("c2", { name: "x", task: "t", agent: "worker", cwd: r.ttt, topicOverride: "ttt 的修正就在這裡做" }, undefined, undefined, f.ctx)) as { content: { text: string }[] };
	assert.equal(ok.content[0]!.text, "launched");
	assert.deepEqual(seen, [{ name: "x", task: "t", agent: "worker", cwd: r.ttt }], "only the passed launch reached the engine, and without the override");
});
