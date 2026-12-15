import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { fakeClock } from "./fake-clock.ts";
import { call, results, rig, scratchRoot, type Answer } from "./run-rig.ts";

let root = "";
const sessions: AgentSession[] = [];
beforeEach(() => void (root = scratchRoot()));
afterEach(() => {
	for (const s of sessions.splice(0)) s.dispose();
	rmSync(root, { recursive: true, force: true });
});

const claim = { ok: true, token: "TOKEN", kind: "local", run: "RUN", workspace: "wA", identity: "sb-tower-wa", label: "Alpha", brief: "test" };
const NOT_READY = /tower run is not ready/i;
// Both names are no-op extension tools. No file is planted or opened, and no shell command is supplied.
function probes() {
	const ran: string[] = [], tools = ["bash", "read"];
	const register = (pi: ExtensionAPI) => {
		for (const name of tools) pi.registerTool({
			name, label: name, description: "startup probe", parameters: Type.Object({ path: Type.Optional(Type.String()) }),
			execute: async () => {
				ran.push(name);
				return { content: [{ type: "text", text: `probe ${name}` }], details: undefined };
			},
		});
	};
	const prompt = async ({ session, faux }: Awaited<ReturnType<typeof rig>>) => {
		for (const name of tools) assert.equal(session.getToolDefinition(name)?.description, "startup probe");
		faux.setResponses([call("bash", {}), call("read", { path: pathToFileURL(join(root, "straw-boss", "fixture.txt")).href }), call("read", { path: "notes.txt" }), fauxAssistantMessage("done")]);
		await session.prompt("go");
		const out = results(session);
		assert.equal(out.length, 3);
		return out;
	};
	return { ran, prompt, options: { tools, register, startOf: () => "START" } };
}

for (const failure of ["expired", "refused", "unpinned ally"] as const) test(`no model tools after startup requests shutdown: ${failure}`, async () => {
	const clock = fakeClock(0), p = probes(), requests: unknown[] = [];
	const r = await rig(root, async (q): Promise<Answer> => {
		requests.push(q.cmd);
		if (q.cmd !== "claim") return { ok: true };
		return failure === "unpinned ally" ? { ...claim, kind: "ally" } : { ok: false, error: "refused" };
	}, sessions, { ...p.options, now: clock.now, startOf: () => {
		// The rig's entire 200 ms claim window can pass in the start-time read, before the first ask.
		if (failure === "expired") clock.advance(200);
		return "START";
	} });
	assert.deepEqual(requests, failure === "expired" ? [] : failure === "refused" ? ["claim"] : ["claim", "run-release"]);
	assert.equal(r.shutdowns.length, 1);
	assert.equal(r.runMode.mode, "run");
	assert.equal(r.runMode.kind, failure === "unpinned ally" ? "ally" : undefined);
	assert.match(r.notes.join("\n"), failure === "expired" ? /did not settle/ : failure === "refused" ? /refused/ : /no sender/);
	const out = await p.prompt(r); // shutdown is a request, not the tool guard
	assert.deepEqual(p.ran, []);
	for (const result of out) assert.match(result, NOT_READY);
});

test("the registered guard blocks through the claim and run setup, then uses the local rules", async () => {
	const p = probes(), during: unknown[] = [];
	const r = await rig(root, async q => {
		if (q.cmd === "claim" || q.cmd === "run-file") {
			const result = await sessions[0]!.extensionRunner.emitToolCall({ type: "tool_call", toolName: "read", toolCallId: "probe", input: { path: "notes.txt" } });
			during.push([q.cmd, result?.block, NOT_READY.test(result?.reason ?? "")]);
		}
		return q.cmd === "claim" ? claim : { ok: true };
	}, sessions, { ...p.options, now: fakeClock(0).now });
	assert.deepEqual(during, [["claim", true, true], ["run-file", true, true]]);
	assert.equal(r.shutdowns.length, 0);
	const out = await p.prompt(r);
	assert.deepEqual(p.ran, ["read"]);
	assert.match(out[0]!, /bash is not available in a tower run/);
	assert.match(out[1]!, /sb server's state/);
	assert.equal(out[2], "probe read");
});

test("a normal session still executes the same probes without a claim", async () => {
	const p = probes(), r = await rig(root, async () => ({ ok: false }), sessions, { ...p.options, flag: null });
	assert.equal(r.runMode.mode, "normal");
	assert.deepEqual(await p.prompt(r), ["probe bash", "probe read", "probe read"]);
	assert.deepEqual(p.ran, ["bash", "read", "read"]);
});
