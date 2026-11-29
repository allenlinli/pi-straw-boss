import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createHost } from "../src/host/index.ts";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { rig } from "./run-rig.ts";
import { fakePi } from "./host-fake.ts";
import { boardRows, boardText, mainsOfNet } from "../src/boardview.ts";
import { render } from "../src/dashboard.ts";
import { subagents } from "../src/netdata.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
// Real host registration and real pi injection/turns (offline faux model); in-memory broker and Maestro launch records.
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; });
async function world() {
	const f = fakePi(`${root}src/host/index.ts`), dir = mkdtempSync(join(tmpdir(), "steer-")), entries: unknown[] = [];
	Object.assign(f.ctx.sessionManager, { getEntries: () => entries, getSessionDir: () => dir, getSessionId: () => "parent", getSessionFile: () => join(dir, "now_parent.jsonl") });
	createHost({ choice: () => ({ host: "sb", from: "test" }), root })(f.pi);
	await f.emit("session_start");
	const tool = f.tools.findLast(t => t.name === "subagent_steer")?.tool;
	assert.ok(tool, "the active host must expose subagent_steer");
	const runs = (globalThis as unknown as Record<symbol, { runningSubagents: Map<string, unknown> }>)[Symbol.for("pi-subagents/runtime")]!.runningSubagents;
	cleanup = async () => { runs.clear(); await f.emit("session_shutdown", { reason: "quit" }); rmSync(dir, { recursive: true, force: true }); };
	const add = (name = "worker", { owner = "parent", ended = false, resumed = false } = {}) => {
		const id = randomUUID(), art = join(dir, "artifacts", owner), sessionFile = join(dir, `now_${id}.jsonl`), activityFile = join(art, "subagent-activity", `${id}.json`), launchScriptFile = join(art, "subagent-scripts", `${name}-${id}.sh`);
		mkdirSync(join(art, "subagent-activity"), { recursive: true }); writeFileSync(activityFile, JSON.stringify({ phase: ended ? "done" : "active" }));
		entries.push({ type: "message", message: { role: "toolResult", toolName: resumed ? "subagent_resume" : "subagent", details: { id, name, launchScriptFile, ...(resumed ? { sessionPath: sessionFile } : { sessionFile }) } } });
		if (!ended) runs.set(id, { id, name, activityFile, sessionFile, launchScriptFile, lifecycle: { process: { kind: "running" } } });
		return { id, name, sessionFile, activityFile };
	};
	const call = (args: { id?: string; name?: string }, message = "Check the units.") => tool.execute("call", { ...args, message }, undefined, undefined, f.ctx) as Promise<{ details: { status: string; resume?: unknown }; content: { text: string }[] }>;
	return { add, call, f, dir, entries, runs };
}

async function connected(w: Awaited<ReturnType<typeof world>>, run: ReturnType<typeof w.add>, { legacy = false, supported = true } = {}) {
	const child = fakePi("child");
	const { steerInbox } = await import("../src/host/steer-bus.ts");
	type Registration = { namespace: string; onReady(ch: unknown): void; onEvent(e: unknown): void };
	const listeners = new Map<string, Registration>();
	for (const [key, pi] of [["child", child.pi], ["parent", w.f.pi]] as const) pi.events.on("intercom:extension-register", raw => {
		const r = raw as Registration;
		if (r.namespace !== `sb.steer.${run.id}`) return;
		if (listeners.has(key)) throw new Error("namespace already registered");
		listeners.set(key, r);
		r.onReady({ snapshot: () => ({ connected: true, supported, owner: { sessionId: "child" } }), ...(!legacy && { unregister: () => listeners.delete(key) }), publish: (payload: unknown) => {
			for (const [peer, listener] of listeners) if (peer !== key && r.namespace === listener.namespace) listener.onEvent({ type: "message", fromSessionId: key, payload });
		} });
	});
	Object.assign(child.ctx.sessionManager, { getSessionFile: () => run.sessionFile });
	steerInbox(child.pi, { PI_SUBAGENT_SESSION: run.sessionFile, PI_SUBAGENT_ID: run.id, PI_SUBAGENT_ACTIVITY_FILE: run.activityFile });
	await child.emit("session_start");
	return child;
}

for (const idle of [false, true]) test(idle ? "an idle resumed child starts a turn" : "its own busy child gets a steer at its next step", async t => {
	const w = await world(), run = w.add("reader", { resumed: idle }), child = await connected(w, run);
	const sessions: AgentSession[] = [], real = await rig(w.dir, async () => ({ ok: false }), sessions, { flag: null });
	t.after(() => real.session.dispose());
	const busy = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
	real.faux.setResponses([...(idle ? [] : [async () => { busy.resolve(); await release.promise; return fauxAssistantMessage("initial step"); }]), fauxAssistantMessage("corrected step")]);
	const initial = idle ? undefined : real.session.prompt("start work"); if (initial) await busy.promise;
	let injected = 0, sent: Promise<void> | undefined;
	real.session.subscribe(e => { if (e.type === "message_start" && e.message.role === "custom" && e.message.customType === "subagent_steer") { injected++; void child.emit("message_start", { message: e.message }); } });
	child.pi.sendMessage = (message, options) => { sent = real.session.sendCustomMessage(message, options); };
	const result = w.call(idle ? { id: run.id } : { name: run.name });
	if (!idle) { assert.equal(injected, 0, "no injection while the current step is held"); release.resolve(); }
	await initial; await sent; assert.equal((await result).details.status, "delivered"); assert.equal(injected, 1);
	assert.match(JSON.stringify(real.session.messages), /Check the units\.[\s\S]+corrected step/);
	const [row] = subagents({ agent_session: { value: join(w.dir, "now_parent.jsonl") } } as never, [{ agent: "pi", agent_status: "blocked", agent_session: { value: run.sessionFile } }] as never, Date.now());
	assert.equal(row!.note, "waiting on a question", "the GUI translates this exact note"); assert.ok(row!.steeredAt);
	assert.match(render({ title: "work", mark: "waiting", head: false, rows: [row!] }, 0, 76, (_tone, s) => s).join("\n"), /waiting on a question.*steered/);
	const main = { key: "parent", role: "main", name: "main", mark: "working", subs: [{ ...row, name: run.name }] };
	const mains = mainsOfNet({ bases: [{ id: "base", label: "base", tabs: [{ label: "tab", units: [main] }] }] } as never);
	assert.match(boardText(boardRows([], mains, Date.now()), Date.now()), /reader.*steer/i, "local work board names the steered child");
	await child.emit("session_shutdown");
});

test("two consecutive steers are delivered on a channel without unregister", async () => {
	const w = await world(), run = w.add(), child = await connected(w, run, { legacy: true });
	const seen: unknown[] = [];
	child.pi.sendMessage = message => { seen.push(message.content); void child.emit("message_start", { message: { ...message, role: "custom" } }); };
	for (const text of ["First", "Second"]) assert.equal((await w.call({ id: run.id }, text)).details.status, "delivered", text);
	assert.deepEqual(seen, ["First", "Second"]); await child.emit("session_shutdown");
});
for (const mode of ["missing", "unsupported"]) test(`a ${mode} intercom extension bus is refused before delivery`, async t => {
	const w = await world(), run = w.add(), child = mode === "unsupported" ? await connected(w, run, { supported: false }) : undefined;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const result = await Promise.race([w.call({ id: run.id }), new Promise<undefined>(res => setImmediate(() => res(undefined)))]);
	t.mock.timers.tick(10_000); await child?.emit("session_shutdown");
	assert.equal(result?.details.status, "refused"); assert.match(result.content[0]!.text, /pi-intercom 0\.18\.1/); assert.deepEqual(child?.sent ?? [], []);
});

test("another main's child is refused, even when its launch entry is in a fork", async () => {
	const w = await world(), mine = w.add(), other = w.add("foreign", { owner: "another" });
	const r = await w.call({ id: other.id }); assert.equal(r.details.status, "refused"); assert.match(r.content[0]!.text, new RegExp(mine.id)); assert.doesNotMatch(r.content[0]!.text, /foreign/);
});
test("an ended child returns exact resume arguments", async () => {
	const w = await world(), child = w.add("old", { ended: true }); const r = await w.call({ id: child.id });
	assert.equal(r.details.status, "refused"); assert.deepEqual(r.details.resume, { name: child.name, sessionPath: child.sessionFile, message: "Check the units." }); assert.match(r.content[0]!.text, /subagent_resume/);
});
for (const kind of ["subagent_result", "subagent_ping"]) test(`${kind} after model fallback resumes the last attempt of this run`, async () => {
	const w = await world(), run = w.add("reader", { ended: true }), other = w.add("reader", { ended: true });
	const last = join(w.dir, `now_${randomUUID()}.jsonl`);
	w.entries.push({ type: "custom_message", customType: kind, details: { id: run.id, name: run.name, attempts: [{ sessionFile: run.sessionFile }, { sessionFile: last }], ...(kind === "subagent_ping" && { sessionFile: last }) } },
		{ type: "custom_message", customType: kind, details: { id: other.id, name: run.name, sessionFile: other.sessionFile } });
	const r = await w.call({ id: run.id });
	assert.deepEqual(r.details.resume, { sessionPath: last, name: run.name, message: "Check the units." });
});

test("pending steer resumes the final fallback before the end message is recorded", async () => {
	const w = await world(), run = w.add(), child = await connected(w, run), last = join(w.dir, "fallback.jsonl");
	const result = w.call({ id: run.id });
	w.runs.delete(run.id);
	w.f.pi.events.emit("subagent:run-end", { v: 1, id: run.id, kind: "result", attempts: [{ sessionFile: run.sessionFile }, { sessionFile: last }] });
	await child.emit("session_shutdown");
	assert.deepEqual((await result).details.resume, { sessionPath: last, name: run.name, message: "Check the units." });
});

test("a request that expires before injection gives the resume call, not delivery", async () => {
	const w = await world(), run = w.add(), child = await connected(w, run);
	const outcome = w.call({ id: run.id }); await child.emit("session_shutdown");
	const r = await outcome; assert.equal(r.details.status, "refused"); assert.deepEqual(r.details.resume, { sessionPath: run.sessionFile, name: run.name, message: "Check the units." });
});
test("no injection receipt within ten seconds is unconfirmed", async t => {
	const w = await world(), run = w.add(), child = await connected(w, run); t.mock.timers.enable({ apis: ["setTimeout"] });
	let settled = false; const result = w.call({ id: run.id }).then(r => { settled = true; return r; });
	t.mock.timers.tick(9999); await new Promise(resolve => setImmediate(resolve)); assert.equal(settled, false, "being queued is not an injection receipt");
	t.mock.timers.tick(1); assert.equal((await result).details.status, "unconfirmed"); await child.emit("session_shutdown");
});
test("an ambiguous exact name lists both ids and sends nothing", async () => {
	const w = await world(), a = w.add(), b = w.add();
	const children = [await connected(w, a), await connected(w, b)], targets: unknown[] = [];
	w.f.pi.events.on("intercom:extension-register", raw => targets.push(raw));
	const r = await w.call({ name: a.name });
	assert.equal(r.details.status, "refused"); for (const id of [a.id, b.id]) assert.match(r.content[0]!.text, new RegExp(id));
	assert.equal(targets.length, 0); assert.deepEqual(children.map(c => c.sent.length), [0, 0]);
	// Positive controls: either inbox would have received a request addressed to its id.
	for (const [i, run] of [a, b].entries()) {
		const c = children[i]!; c.pi.sendMessage = m => { c.sent.push(m.content); void c.emit("message_start", { message: { ...m, role: "custom" } }); };
		assert.equal((await w.call({ id: run.id })).details.status, "delivered");
	}
	assert.deepEqual(children.map(c => c.sent.length), [1, 1]);
	for (const c of children) await c.emit("session_shutdown");
});
