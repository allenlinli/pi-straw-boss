import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { leadSessions } from "../src/lead.ts";
import { idleClock } from "../src/idlewake.ts";
import { ENTRY } from "../src/state.ts";
import { MESSAGE_TYPE } from "../src/link/turn.ts";
import { type Agent, World } from "./fakes.ts";

const HOUR = 3600_000, MB = 1024 * 1024, TYPE = "straw-boss-long-run";
const worlds: World[] = [];
afterEach(async () => { for (const w of worlds.splice(0)) await w.stopAll(); });

// Drive the real session's minute look. Two loads in one process share the same clock, two processes do not.
function machine(hours = 8, mb = 700) {
	const w = new World(); worlds.push(w);
	const cwd = join(w.stateDir, "acme");
	mkdirSync(join(cwd, ".straw-boss"), { recursive: true });
	writeFileSync(join(cwd, ".straw-boss", "apps.json"), JSON.stringify({ integration: { project: "acme" } }));
	let now = Date.now(), samples = 0, up = true;
	const watches: { key: string }[] = [];
	const reading = { hours, mb, timeout: false };
	const longRun = { usage: async () => { samples++; return reading.timeout ? undefined : { hours: reading.hours, bytes: reading.mb * MB }; } };
	async function load(entries: Agent["entries"] = [], env: Record<string, string> = {}, promote = true) {
		let look: (() => Promise<void>) | undefined;
		const a = w.agent({ id: "main-1", tab: "wA:t1", pane: "wA:p1", ui: true, entries, env, deps: {
			longRun, cwd: () => cwd, now: () => now, idleLook: fn => (look = fn, () => {}),
			ask: async r => r.cmd === "watch-list" && up ? { ok: true, watches, snoozes: true } : { ok: false, error: "unavailable" },
		} });
		a.cwd = cwd;
		if (env.STRAW_BOSS_ROLE === "train") Object.assign(w.herdr.pane(a.pane).tokens, { sb_open_main: "1", sb_train: "acme/2026-11-06-m", sb_opened_by: "integ-x" });
		await a.start();
		if (promote) await a.call("boss_promote");
		return {
			a, look: async () => { await look?.(); }, sent: () => a.sent.filter(m => m.customType === TYPE),
			async next(customType?: string) {
				const start = customType ? { messageType: "custom", message: { role: "custom", customType } } : { messageType: "user", prompt: "continue" };
				const replies = await a.fireAll("before_agent_start", { ...start, systemPromptOptions: { sections: {} } });
				return replies.flatMap(r => { const m = (r as { message?: { customType: string; content: string } }).message; return m?.customType === TYPE ? [m] : []; });
			},
		};
	}
	return { w, load, watches, reading, advance: (ms: number) => now += ms, samples: () => samples, server: (on: boolean) => up = on,
		config: (v: unknown) => writeFileSync(join(w.stateDir, "config.json"), typeof v === "string" ? v : JSON.stringify({ longRun: v })),
	};
}

test("both process limits are inclusive; only one idle wake, with the actual reading and the handoff order", async () => {
	for (const [hours, mb, count] of [[7.99, 1023, 0], [80, 699.99, 0], [8, 700, 1], [0.2, 1024, 1]] as const) {
		const m = machine(hours, mb), r = await m.load();
		await r.look(); await r.look();
		assert.equal(r.sent().length, count, `${hours}h ${mb} MB`);
		assert.equal(m.samples(), 1);
		if (count) {
			const [msg] = r.sent(); assert.equal(msg!.triggerTurn, true);
			assert.match(msg!.content, new RegExp(`${hours} h.*${mb} MB`));
			assert.match(msg!.content, /child.*monitor.*dialog.*todos.*boss_handover.*reason.*write.*handoff.*boss_handover.*boss_rotate.*same process/i);
			assert.deepEqual(r.a.userSent, []);
		}
	}
});

test("never mid-turn, between retries, with pending messages or while a dialog, child, monitor or watch is live", async () => {
	const m = machine(), r = await m.load(), { a } = r;
	await a.fire("agent_start"); await a.fire("agent_end"); await r.look();
	a.pending = true; await a.fire("agent_settled"); await r.look(); a.pending = false;
	a.idle = false; await r.look(); a.idle = true;
	await a.fire("ui_prompt_start"); await r.look(); await a.fire("ui_prompt_end");
	m.w.herdr.pane(a.pane).agent_status = "blocked"; await r.look(); m.w.herdr.pane(a.pane).agent_status = "idle";
	a.emit("monitor:started", { monitorId: "1", command: "test" }); await r.look(); a.emit("monitor:finished", { monitorId: "1", status: "completed" });
	m.watches.push({ key: "build" }); await r.look(); m.watches.pop();
	m.server(false); await r.look(); m.server(true);
	const slot = Symbol.for("pi-subagents/runtime"), host = globalThis as Record<symbol, unknown>, before = host[slot];
	try { host[slot] = { runningSubagents: new Map([["kid", { id: "kid" }]]) }; await r.look(); } finally { host[slot] = before; }
	assert.equal(r.sent().length, 0); await r.look(); assert.equal(r.sent().length, 1);
});

test("after two hours without a break the next local message carries it instead of a wake", async () => {
	const m = machine(), r = await m.load();
	r.a.emit("monitor:started", { monitorId: "1" }); await r.look();
	m.advance(2 * HOUR - 1); assert.deepEqual(await r.next(), []);
	m.advance(1); await r.look(); assert.deepEqual(await r.next(MESSAGE_TYPE), []);
	await r.a.fire("message_start", { message: { role: "custom", customType: MESSAGE_TYPE } });
	assert.deepEqual(await r.next(), []); await r.a.fire("agent_settled");
	assert.equal((await r.next("subagent_result")).length, 1); assert.deepEqual(await r.next(), []);
	r.a.emit("monitor:finished", { monitorId: "1", status: "completed" }); await r.look(); assert.deepEqual(r.sent(), []);
});

test("reload preserves the twelve hour cooldown, but a new process inherits no cooldown", async () => {
	const m = machine(), r = await m.load(); await r.look(); assert.equal(r.sent().length, 1);
	await r.a.stop("reload"); const again = await m.load(r.a.entries);
	m.advance(12 * HOUR - 1); await again.look(); assert.equal(again.sent().length, 0);
	const successor = await machine().load(r.a.entries); await successor.look(); assert.equal(successor.sent().length, 1);
	m.advance(1); await again.look(); assert.equal(again.sent().length, 1);
});

test("a successor whose predecessor never acknowledged takeover can itself hand over, but still gets no boss_rotate advice", async () => {
	for (const live of [false, true]) {
		const m = machine(28, 1081), r = await m.load([{ customType: ENTRY, data: { handoverFrom: "gone-main" } }]);
		const replies: boolean[] = [];
		r.a.emit("straw-boss:rotation-advisory", { v: 1, sessionId: r.a.id, reply: (ok: boolean) => replies.push(ok) });
		assert.deepEqual(replies, [false]);
		if (live) r.a.emit("monitor:started", { monitorId: "1" });
		await r.look(); m.advance(2 * HOUR); await r.look();
		assert.equal(r.sent().length, live ? 0 : 1);
		assert.equal((await r.next()).length, live ? 1 : 0);
		assert.deepEqual(await r.next(), []);
	}
});

test("a dialog's unawaited end can arrive before its start without silencing later reminders", async () => {
	const r = await machine().load();
	await r.a.fire("ui_prompt_end", { kind: "select" }); await r.a.fire("ui_prompt_start", { kind: "select" });
	await r.look(); assert.equal(r.sent().length, 1);
});

test("the reminder's own turn is not new work that earns another idle nudge", async () => {
	for (const duty of ["coordinator", "standing"]) {
		const m = machine(7, 710), r = await m.load([{ customType: ENTRY, data: { duty } }]);
		const turn = async () => { await r.a.fire("agent_start"); await r.a.fire("agent_settled"); };
		const nudges = () => r.a.sent.filter(msg => msg.customType === (duty === "standing" ? "straw-boss-arm" : "straw-boss-wrap")).length;
		m.advance(2 * HOUR); await r.look(); assert.equal(nudges(), 1); await turn();
		m.reading.hours = 9; m.advance(HOUR); await r.look(); assert.equal(r.sent().length, 1); await turn();
		m.advance(2 * HOUR); await r.look(); assert.equal(nudges(), 1, duty);
		await turn(); m.advance(2 * HOUR); await r.look(); assert.equal(nudges(), 2, "real work starts a new idle period");
	}
});

test("a reminder keeps the boss's hold until real work starts", () => {
	let now = 0;
	const clock = idleClock(() => now, HOUR);
	clock.hold(); clock.ownTurn(); clock.start(); clock.settle(); now += HOUR;
	assert.equal(clock.due(false), false);
	clock.start(); clock.settle(); now += HOUR;
	assert.equal(clock.due(false), true);
});

test("one footprint timeout preserves the last reading and does not restart the wait", async () => {
	const m = machine(28, 1081), r = await m.load();
	r.a.emit("monitor:started", { monitorId: "1" }); await r.look();
	m.reading.timeout = true; m.advance(HOUR); await r.look();
	m.advance(HOUR); m.reading.timeout = false; await r.look();
	assert.equal(m.samples(), 3);
	assert.match((await r.next())[0]!.content, /28 h.*1081 MB/);
});

test("a main's boss_snooze holds both deliveries until its deadline", async () => {
	const m = machine(), r = await m.load();
	r.a.emit("monitor:started", { monitorId: "1" }); await r.look();
	await r.a.tool("boss_snooze", { why: "waiting for CI", for: "3h" });
	m.advance(2 * HOUR); assert.deepEqual(await r.next(), []);
	r.a.emit("monitor:finished", { monitorId: "1", status: "completed" }); await r.look(); assert.equal(r.sent().length, 0);
	m.advance(HOUR); await r.look(); assert.equal(r.sent().length, 1);
});

test("switch off, custom limits, unreadable JSON and invalid numbers", async () => {
	for (const [config, hours, mb, count] of [[{ enabled: false }, 9, 2000, 0], [{ hours: 4, mb: 400 }, 4, 400, 1], [{ anyAgeMB: 600 }, 1, 600, 1], ["{", 8, 700, 1], [{ hours: -1, mb: "1", anyAgeMB: 0 }, 1, 20, 0]] as const) {
		const m = machine(hours, mb); m.config(config); const r = await m.load(); await r.look();
		assert.equal(r.sent().length, count, JSON.stringify(config));
		if (typeof config === "object" && "enabled" in config) assert.equal(m.samples(), 0);
	}
});

test("only working local mains: coordinator, standing (including lead), or integrator between trains", async () => {
	for (const duty of ["coordinator", "standing", "integrator", "releaser", "worker"]) {
		const m = machine(), r = await m.load([{ customType: ENTRY, data: { duty, dutyAt: 1 } }]);
		await r.look(); assert.equal(r.sent().length, ["coordinator", "standing", "integrator"].includes(duty) ? 1 : 0, duty);
	}
	const lead = machine(), standing = await lead.load([{ customType: ENTRY, data: { duty: "standing", dutyAt: 7, lead: { project: "acme", at: 7 } } }]);
	assert.ok(leadSessions(lead.w.stateDir).has(standing.a.id));
	await standing.look(); assert.equal(standing.sent().length, 1);
	const office: Record<string, string>[] = [{}, { STRAW_BOSS_ROLE: "tower" }, { STRAW_BOSS_ROLE: "train" }, { PI_SUBAGENT_ID: "kid" }];
	for (const vars of office) {
		const other = machine(), r = await other.load([], vars, false);
		if (vars.STRAW_BOSS_ROLE === "train") assert.equal(r.a.tokens.sb_role, "train");
		await r.look(); assert.equal(r.sent().length, 0); assert.equal(other.samples(), 0);
	}
	const m = machine(), r = await m.load();
	await r.a.tool("boss_duty", { duty: "integrator", reason: "schedule trains" });
	const train = { id: 1, subject: "depart", status: "pending", metadata: { sb: { kind: "train", project: "acme" } } };
	r.a.entries.push({ customType: "todo/v1", data: { v: 1, nextId: 2, tasks: [train] } });
	await r.look(); train.status = "in_progress"; await r.look(); train.status = "completed";
	assert.equal(r.sent().length, 0);
	const pane = m.w.herdr.addPane("wA:p2", "wA:t1"); Object.assign(pane.tokens, { sb_role: "train", sb_train: "acme/2026-11-06-m" });
	await r.look(); m.advance(2 * HOUR); await r.look(); assert.deepEqual(await r.next(), []); assert.equal(r.sent().length, 0);
	m.w.herdr.panes = m.w.herdr.panes.filter(p => p !== pane); await r.look(); assert.equal(r.sent().length, 1);
});
