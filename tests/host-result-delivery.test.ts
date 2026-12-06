import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, type ExtensionAPI, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { keptEnds, resultDelivery, steerKept } from "../src/host/result-delivery.ts";
import { simpleApi } from "../src/host/surface.ts";

// A run's end reaches its parent once, whatever pi does with its queue (12/05: loadgate-review finished at 08:39:22 while its main waited in robot_hand; Maestro
// steered the result into pi's queue; robot_hand's turn_end abort made pi's TUI empty that queue; the main never got it). A real pi session with a faux model, sb's
// host surface built as engine.ts builds it, and Maestro's own delivery sending through it. Stand-in: `abortHandler` does what pi's interactive mode binds
// (restoreQueuedMessagesToEditor with abort: clear both queues, then abort); a session bound without it aborts as pi's RPC mode, a compaction or a teardown does.

type Step = Parameters<ReturnType<typeof createFauxCore>["setResponses"]>[0][number];
const call = (name: string) => fauxAssistantMessage([fauxToolCall(name, {})]);

async function world({ tui }: { tui: boolean }) {
	keptEnds().clear();
	const root = realpathSync(mkdtempSync(join(tmpdir(), "psb-result-"))), agentDir = join(root, "agent"), project = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(project, { recursive: true });
	const faux = createFauxCore({ models: [{ id: "faux-1" }] });
	const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
	runtime.registerProvider("faux", { api: faux.api as never, baseUrl: "http://faux.invalid", apiKey: "x", streamSimple: faux.streamSimple as never, models: [{ id: "faux-1", name: "faux", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4000 }] });
	const quiets: (() => void)[] = [];
	let api!: ExtensionAPI, raw!: ExtensionAPI, hold = false, gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
	const loader = new DefaultResourceLoader({
		cwd: project, agentDir, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [(pi) => {
			// sb's host surface, as engine.ts builds it (a /reload builds it again).
			raw = pi;
			api = simpleApi(pi, { persistentRole: () => false, delivery: resultDelivery(pi, { later: (fn) => void quiets.push(fn) }) });
			// robot_hand as pi-robot-hand 0.9.0 has it: the call waits for the user's pick; a pi command put in the prompt ends the batch (terminate) and holds
			// the session for it, aborting at the turn's end so pi is idle when the user presses Enter.
			pi.registerTool({ name: "robot_hand", label: "robot_hand", description: "hand the user a command", parameters: Type.Object({}), execute: async () => {
				started.resolve();
				await gate.promise;
				return { content: [{ type: "text", text: "The user put `/boss unpark all` in their prompt." }], details: undefined, ...(hold ? { terminate: true } : {}) };
			} });
			pi.on("turn_end", (_event, ctx) => void (hold && ctx.abort()));
			pi.on("agent_end", () => void (hold = false));
		}],
	});
	await loader.reload();
	const { session } = await createAgentSession({ cwd: project, agentDir, modelRuntime: runtime, model: runtime.getModel("faux", "faux-1")!, resourceLoader: loader, sessionManager: SessionManager.inMemory(), settingsManager: SettingsManager.inMemory({}) } as never);
	const escape = () => { session.clearQueue(); return session.abort(); };
	await session.bindExtensions((tui ? { abortHandler: () => void escape(), mode: "tui" } : {}) as never);
	const { createDelivery } = await import("@weihung1017/maestro/pi/subagents/delivery");
	/** The child's end as Maestro delivers it to the parent: through the API it holds (sb's surface), with a turn, as a steer while the parent runs. */
	const deliver = (id: string) => createDelivery({ runtime: { runningSubagents: new Map(), liveApi: api } as never, updateWidget() {}, startPersistentStopTimeout() {} }).deliverPiCompletion(
		{ id, name: "loadgate-review", agent: "reviewer", lifecycle: { delivery: "pending" } } as never,
		{ run: {}, name: "loadgate-review", task: "review", summary: "Blocking: P0=0 P1=0", summarySource: "child", sessionFile: "/s/review.jsonl", exitCode: 0, elapsed: 114 } as never,
		{ id: "t", name: "loadgate-review", prompt: "review two slices", role: "reviewer", cwd: "/" } as never, {} as never);
	/** One of sb's own steers (session.ts hands an inherited run's result over so), sent while the parent may run a turn. */
	const steer = (id: string) => steerKept(raw, { customType: "straw-boss-orphan-result", content: `Straw Boss: ${id} finished`, display: true, details: { id, runs: [{ id }] } }, { triggerTurn: true, deliverAs: "steer" });
	const results = (id: string, type = "subagent_result") => session.messages.filter((m) => m.role === "custom" && m.customType === type && (m.details as { id?: string } | undefined)?.id === id).length;
	/** The assistant texts after the result of run `id`: what the parent said once it held it. */
	const answers = (id: string) => {
		const at = session.messages.findIndex((m) => m.role === "custom" && (m.details as { id?: string } | undefined)?.id === id);
		return at < 0 ? [] : session.messages.slice(at + 1).flatMap((m) => (m.role === "assistant" ? m.content.flatMap((c) => (c.type === "text" && c.text ? [c.text] : [])) : []));
	};
	const said = () => session.messages.flatMap((m) => (m.role === "assistant" ? m.content.flatMap((c) => (c.type === "text" && c.text ? [c.text] : [])) : []));
	return {
		session, faux, deliver, steer, results, answers, said, escape,
		/** `QUIET_MS` passes: what the host put off after an aborted settle runs. */
		quiet: () => { for (const fn of quiets.splice(0)) fn(); },
		toolStarted: () => started.promise,
		/** The user's pick ends the robot_hand call; `hold`: it was a pi command put in the prompt. */
		pick: (held: boolean) => { hold = held; gate.resolve(); },
		/** A model response that waits until `release()`, so a result can arrive while the parent streams. */
		blocking: (): { step: Step; streaming: Promise<void>; release: () => void } => {
			const streaming = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
			return { step: async () => { streaming.resolve(); await release.promise; return fauxAssistantMessage("half a reply"); }, streaming: streaming.promise, release: release.resolve };
		},
		close: () => { session.dispose(); keptEnds().clear(); rmSync(root, { recursive: true, force: true }); gate = Promise.withResolvers(); started = Promise.withResolvers(); },
	};
}

test("a result that arrives while robot_hand waits survives its abort: it goes into the transcript with no turn, and the parent reads it at its next turn, once (12/05 loadgate-review)", async (t) => {
	const w = await world({ tui: true });
	t.after(w.close);
	w.faux.setResponses([call("robot_hand"), fauxAssistantMessage("noted ML4 and the review"), fauxAssistantMessage("EXTRA")]);
	const run = w.session.prompt("load is down: offer /boss unpark all");
	await w.toolStarted();
	await w.deliver("run-1");
	w.pick(true);
	await run;
	assert.equal(w.results("run-1"), 0, "pi's TUI emptied its queue with robot_hand's abort, as on 12/05");
	w.quiet();
	assert.equal(w.results("run-1"), 1, "the result is in the transcript");
	assert.ok(w.session.isIdle, "and started no turn: robot_hand's hold stands");
	assert.equal(keptEnds().size, 0);
	await w.session.prompt("ML4: load is 26, browser stage resumed");
	assert.equal(w.results("run-1"), 1, "once");
	assert.deepEqual(w.answers("run-1"), ["noted ML4 and the review"], "the next turn has it");
	assert.ok(!w.said().includes("EXTRA"), "no second wake");
});

test("Escape while the parent streams empties pi's queue too: the result goes into the transcript with no turn, once", async (t) => {
	const w = await world({ tui: true });
	t.after(w.close);
	const b = w.blocking();
	w.faux.setResponses([b.step, fauxAssistantMessage("acting on the review"), fauxAssistantMessage("EXTRA")]);
	const run = w.session.prompt("work");
	await b.streaming;
	await w.deliver("run-2");
	const stopped = w.escape();
	b.release();
	await stopped;
	await run;
	assert.equal(w.results("run-2"), 0);
	w.quiet();
	assert.equal(w.results("run-2"), 1);
	assert.ok(w.session.isIdle, "the boss's Escape stands");
	await w.session.prompt("go on");
	assert.equal(w.results("run-2"), 1);
	assert.deepEqual(w.answers("run-2"), ["acting on the review"]);
	assert.ok(!w.said().includes("EXTRA"));
});

test("an abort that leaves pi's queue alone (RPC, a compaction): the next run takes the result from the queue, and the host sends nothing more", async (t) => {
	const w = await world({ tui: false });
	t.after(w.close);
	const b = w.blocking();
	w.faux.setResponses([b.step, fauxAssistantMessage("acting on the review"), fauxAssistantMessage("EXTRA")]);
	const run = w.session.prompt("work");
	await b.streaming;
	await w.deliver("run-3");
	const stopped = w.session.abort();
	b.release();
	await stopped;
	await run;
	assert.equal(w.results("run-3"), 0, "still in pi's queue");
	w.quiet();
	assert.equal(w.results("run-3"), 0, "outside the TUI an abort puts nothing into the transcript");
	await w.session.prompt("go on");
	assert.equal(w.results("run-3"), 1, "delivered once, from pi's queue");
	assert.deepEqual(w.answers("run-3"), ["acting on the review"]);
	assert.ok(!w.said().includes("EXTRA"), "the host did not send it again");
});

test("a result pi takes from its queue at the next step goes once, with no second turn", async (t) => {
	const w = await world({ tui: true });
	t.after(w.close);
	w.faux.setResponses([call("robot_hand"), fauxAssistantMessage("acting on the review"), fauxAssistantMessage("EXTRA")]);
	const run = w.session.prompt("offer a shell command");
	await w.toolStarted();
	await w.deliver("run-4");
	w.pick(false);
	await run;
	assert.equal(w.results("run-4"), 1);
	assert.deepEqual(w.answers("run-4"), ["acting on the review"]);
	assert.ok(!w.said().includes("EXTRA"));
	assert.equal(keptEnds().size, 0, "nothing kept once pi delivered it");
});

test("an RPC client's clear_queue and abort, then a /reload: the result stays owed and goes when the next run settles without an abort", async (t) => {
	const w = await world({ tui: false });
	t.after(w.close);
	const b = w.blocking();
	w.faux.setResponses([b.step, fauxAssistantMessage("reloaded"), fauxAssistantMessage("acting on the review"), fauxAssistantMessage("EXTRA")]);
	const run = w.session.prompt("work");
	await b.streaming;
	await w.deliver("run-5");
	const stopped = w.escape();
	b.release();
	await stopped;
	await run;
	w.quiet();
	assert.equal(w.results("run-5"), 0);
	await w.session.reload();
	await w.session.prompt("reloaded?");
	assert.equal(w.results("run-5"), 1);
	assert.deepEqual(w.answers("run-5"), ["acting on the review"]);
	assert.ok(!w.said().includes("EXTRA"));
});

// (a) sb's own steers ride the same queue: an inherited run's result, a straggler's offer, a restored run's resume, a revived child's result, an unpark, a watch's wake.
test("one of sb's own steers the dequeue key took back goes again after the run, once, and starts the turn that answers it", async (t) => {
	const w = await world({ tui: true });
	t.after(w.close);
	const b = w.blocking();
	w.faux.setResponses([b.step, fauxAssistantMessage("acting on the orphan"), fauxAssistantMessage("EXTRA")]);
	const run = w.session.prompt("work");
	await b.streaming;
	w.steer("orphan-1");
	w.session.clearQueue(); // pi's dequeue key: the queue goes back to the editor with no abort, and only typed text with it
	b.release();
	await run;
	await w.session.waitForIdle();
	assert.equal(w.results("orphan-1", "straw-boss-orphan-result"), 1, "sent again, once");
	assert.deepEqual(w.answers("orphan-1"), ["acting on the orphan"]);
	assert.ok(!w.said().includes("EXTRA"));
	assert.equal(keptEnds().size, 0);
});

test("one of sb's own steers pi delivers from its queue is not kept, and a steer sent while pi is idle is never kept", async (t) => {
	const w = await world({ tui: true });
	t.after(w.close);
	const b = w.blocking();
	w.faux.setResponses([b.step, fauxAssistantMessage("acting on the orphan"), fauxAssistantMessage("idle one"), fauxAssistantMessage("EXTRA")]);
	const run = w.session.prompt("work");
	await b.streaming;
	w.steer("orphan-2");
	assert.equal(keptEnds().size, 1, "kept while it waits in pi's queue");
	b.release();
	await run;
	assert.equal(w.results("orphan-2", "straw-boss-orphan-result"), 1);
	assert.equal(keptEnds().size, 0, "pi delivered it: nothing kept");
	w.steer("orphan-3");
	await w.session.waitForIdle();
	assert.equal(w.results("orphan-3", "straw-boss-orphan-result"), 1);
	assert.equal(keptEnds().size, 0, "an idle pi starts the turn at once: nothing to keep");
	assert.ok(!w.said().includes("EXTRA"));
});

// A fake pi for what a real session cannot stage cheaply: other sessions in the same process, and the clock.
function fakePi() {
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>(), sent: { message: { customType?: string; details?: unknown }; options: unknown }[] = [];
	const pi = { on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => void handlers.set(name, [...(handlers.get(name) ?? []), fn]), sendMessage: (message: never, options: unknown) => void sent.push({ message, options }) } as unknown as ExtensionAPI;
	const emit = async (name: string, event: unknown, ctx: unknown) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); };
	let idle = false;
	const ctxOf = (id: string, parent?: string) => ({ mode: "tui", isIdle: () => idle, sessionManager: { getSessionId: () => id, getSessionFile: () => `/s/${id}.jsonl`, getHeader: () => ({ type: "session", id, ...(parent ? { parentSession: parent } : {}) }) } });
	return { pi, sent, emit, ctxOf, setIdle: (v: boolean) => void (idle = v) };
}
const orphan = (id: string) => ({ customType: "straw-boss-orphan-result", content: `Straw Boss: ${id} finished`, display: true, details: { id } });
/** A steer kept in session `a` (sent while it ran a turn), then the start of session `b` for `reason`. */
async function keptThen(reason: string, b: string, parent?: string) {
	keptEnds().clear();
	const f = fakePi(), d = resultDelivery(f.pi, { later: () => {} }), a = f.ctxOf("a");
	await f.emit("session_start", { type: "session_start", reason: "startup" }, a);
	await f.emit("agent_start", { type: "agent_start" }, a);
	d.send(orphan("o1"), { triggerTurn: true, deliverAs: "steer" });
	f.sent.length = 0;
	f.setIdle(true);
	await f.emit("agent_settled", { type: "agent_settled", aborted: true }, a); // aborted: not resent here
	const next = f.ctxOf(b, parent);
	await f.emit("session_start", { type: "session_start", reason, previousSessionFile: "/s/a.jsonl" }, next);
	await f.emit("agent_settled", { type: "agent_settled", aborted: false }, next);
	return f.sent.map((s) => (s.message.details as { id: string }).id);
}

// (b) R-F002: a kept message belongs to the session it was sent into, or to that session's rotation successor (boss_rotate: pi's newSession with the old file as parent).
test("a kept steer goes to its own session after a /reload and to a boss_rotate successor; a /resume, a fork or a plain /new does not get it, and it waits for its own session (RV-F004)", async (t) => {
	t.after(() => keptEnds().clear());
	const warn = t.mock.method(console, "warn", () => {});
	assert.deepEqual(await keptThen("reload", "a"), ["o1"], "a /reload is the same session");
	assert.deepEqual(await keptThen("new", "b", "/s/a.jsonl"), ["o1"], "boss_rotate's successor owns its work");
	assert.deepEqual(await keptThen("resume", "c"), [], "an unrelated /resume gets nothing");
	assert.equal(keptEnds().size, 1, "it stays kept for its own session");
	assert.deepEqual(await keptThen("fork", "d", "/s/a.jsonl"), [], "a fork is not the session's successor");
	assert.deepEqual(await keptThen("new", "e"), [], "a plain /new names no parent");
	assert.equal(keptEnds().size, 1);
	assert.equal(warn.mock.callCount(), 0, "nothing dropped, nothing logged");
});

test("a kept steer of a session left for another one in the same process goes when that session comes back (RV-F004)", async (t) => {
	t.after(() => keptEnds().clear());
	keptEnds().clear();
	const f = fakePi(), d = resultDelivery(f.pi, { later: () => {} }), a = f.ctxOf("a"), b = f.ctxOf("b");
	await f.emit("session_start", { type: "session_start", reason: "startup" }, a);
	d.send(orphan("o1"), { triggerTurn: true, deliverAs: "steer" });
	f.sent.length = 0;
	f.setIdle(true);
	await f.emit("session_start", { type: "session_start", reason: "new", previousSessionFile: "/s/a.jsonl" }, b);
	await f.emit("agent_settled", { type: "agent_settled", aborted: false }, b);
	assert.equal(f.sent.length, 0, "not into the plain /new");
	await f.emit("session_start", { type: "session_start", reason: "resume", previousSessionFile: "/s/b.jsonl" }, a);
	await f.emit("agent_settled", { type: "agent_settled", aborted: false }, a);
	assert.deepEqual(f.sent.map((s) => (s.message.details as { id: string }).id), ["o1"], "back in its own session it goes");
	assert.equal(keptEnds().size, 0);
});

// (c) R-F001: in pi's TUI, the one abort that leaves the queue is a compaction's: its kept message stays for the queue's own delivery.
test("a compaction's abort in the TUI leaves pi's queue: nothing goes into the transcript then, and the next run delivers the result once", async (t) => {
	const w = await world({ tui: true });
	t.after(w.close);
	const b = w.blocking();
	w.faux.setResponses([b.step, fauxAssistantMessage("acting on the review"), fauxAssistantMessage("EXTRA")]);
	const run = w.session.prompt("work");
	await b.streaming;
	await w.deliver("run-6");
	const compacted = w.session.compact().catch(() => undefined); // /compact while the turn streams: pi aborts it without emptying the queue
	b.release();
	await compacted;
	await run;
	w.quiet();
	assert.equal(w.results("run-6"), 0, "still in pi's queue");
	await w.session.prompt("go on");
	assert.equal(w.results("run-6"), 1, "once, from the queue");
	assert.deepEqual(w.answers("run-6"), ["acting on the review"]);
	assert.ok(!w.said().includes("EXTRA"));
});

test("after an aborted settle in the TUI, a session teardown or a new run keeps the message for later, and a settle outside the TUI puts nothing off", async (t) => {
	t.after(() => keptEnds().clear());
	for (const [move, mode] of [["session_shutdown", "tui"], ["agent_start", "tui"], ["session_before_compact", "tui"], [undefined, "rpc"]] as const) {
		keptEnds().clear();
		const later: (() => void)[] = [];
		const f = fakePi(), d = resultDelivery(f.pi, { later: (fn) => void later.push(fn) }), a = { ...f.ctxOf("a"), mode };
		await f.emit("session_start", { type: "session_start", reason: "startup" }, a);
		d.send(orphan("o1"), { triggerTurn: true, deliverAs: "steer" });
		f.sent.length = 0;
		f.setIdle(true);
		await f.emit("agent_settled", { type: "agent_settled", aborted: true }, a);
		if (move) await f.emit(move, { type: move }, a);
		for (const fn of later.splice(0)) fn();
		assert.equal(f.sent.length, 0, `${move ?? mode}: nothing sent`);
		assert.equal(keptEnds().size, 1, `${move ?? mode}: still kept`);
	}
});

// (d) R-F003: the store is bounded when every settle is aborted: 24 h and 50 messages, the oldest going first, with one log line each time.
test("a kept message older than 24 h is dropped rather than sent, and the 51st kept message drops the oldest, each logged once", async (t) => {
	t.after(() => keptEnds().clear());
	const warn = t.mock.method(console, "warn", () => {});
	keptEnds().clear();
	let now = 1_000_000;
	const f = fakePi(), d = resultDelivery(f.pi, { later: () => {}, now: () => now }), a = f.ctxOf("a");
	await f.emit("session_start", { type: "session_start", reason: "startup" }, a);
	for (let i = 1; i <= 51; i++) (now++, d.send(orphan(`o${i}`), { triggerTurn: true, deliverAs: "steer" }));
	assert.equal(keptEnds().size, 50);
	assert.ok(![...keptEnds().keys()].some((k) => k.includes('"o1"')), "the oldest went");
	assert.equal(warn.mock.callCount(), 1);
	assert.match(String(warn.mock.calls[0]!.arguments[0]), /dropped 1 kept .*50/);
	f.sent.length = 0;
	now += 24 * 3_600_000 - 24; // o27..o51 are under a day old, o2..o26 over it
	f.setIdle(true);
	await f.emit("agent_settled", { type: "agent_settled", aborted: false }, a);
	assert.deepEqual(f.sent.map((s) => (s.message.details as { id: string }).id), Array.from({ length: 25 }, (_, i) => `o${i + 27}`), "only the ones under a day old go");
	assert.equal(warn.mock.callCount(), 2, "one more line for the 25 too old");
	assert.match(String(warn.mock.calls[1]!.arguments[0]), /dropped 25 kept .*24 h/);
	assert.equal(keptEnds().size, 0);
});

// RV-F001: the TUI empties the queue and then aborts; a message that arrives between the two, while the aborted run winds down, stays in the queue.
test("a result queued after the TUI emptied pi's queue, while the aborted run winds down, stays in the queue: nothing goes into the transcript then, and the next run delivers it once", async (t) => {
	const w = await world({ tui: true });
	t.after(w.close);
	const b = w.blocking();
	w.faux.setResponses([b.step, fauxAssistantMessage("acting on the review"), fauxAssistantMessage("EXTRA")]);
	const run = w.session.prompt("work");
	await b.streaming;
	const stopped = w.escape(); // the queue is emptied, then the abort signalled; the run is still active
	await w.deliver("run-8");
	assert.equal(keptEnds().size, 1, "kept, with the run aborting");
	b.release();
	await stopped;
	await run;
	w.quiet();
	assert.equal(w.results("run-8"), 0, "still in pi's queue: not stored as well");
	await w.session.prompt("go on");
	assert.equal(w.results("run-8"), 1, "once, from the queue");
	assert.deepEqual(w.answers("run-8"), ["acting on the review"]);
	assert.ok(!w.said().includes("EXTRA"));
	assert.equal(keptEnds().size, 0);
});

// RV-F002: a kept message is keyed by what it carries; a watch that flips back (red, green, red) sends two equal lines, which its change id tells apart.
test("a watch that flips back in one busy turn: an abort drops green and the second red, and both go into the transcript, in order", async (t) => {
	t.after(() => keptEnds().clear());
	keptEnds().clear();
	const later: (() => void)[] = [];
	const f = fakePi(), d = resultDelivery(f.pi, { later: (fn) => void later.push(fn) }), a = f.ctxOf("a");
	await f.emit("session_start", { type: "session_start", reason: "startup" }, a);
	const line = (id: string, text: string) => ({ customType: "straw-boss-watch", content: text, display: true, details: { key: "u1", state: "changed", id } });
	for (const [id, text] of [["c1", "CI red"], ["c2", "CI green"], ["c3", "CI red"]]) d.send(line(id, text), { triggerTurn: true, deliverAs: "followUp" });
	await f.emit("message_end", { type: "message_end", message: { role: "custom", ...line("c1", "CI red") } }, a);
	f.sent.length = 0;
	f.setIdle(true);
	await f.emit("agent_settled", { type: "agent_settled", aborted: true }, a);
	for (const fn of later.splice(0)) fn();
	assert.deepEqual(f.sent.map((s) => (s.message as { content?: string }).content), ["CI green", "CI red"]);
});
