import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerBoss } from "../src/boss.ts";
import type { CloseoutRun } from "../src/closeoutrule.ts";
import { createDeadPanes } from "../src/deadpane.ts";
import type { HerdrRun } from "../src/herdr.ts";
import { createRescue } from "../src/host/rescue.ts";
import { stopRun } from "../src/host/run-stop.ts";
import { restored } from "../src/restored.ts";
import { openSuccessor, reviveMain } from "../src/reviver.ts";
import { recordPath } from "../src/roles.ts";
import { registerSession } from "../src/session.ts";
import { type Config, createKit } from "../src/state.ts";
import { readRecord, updateRecord } from "../src/stragglerrecord.ts";
import { until, World } from "./fakes.ts";
import { fakePi } from "./host-fake.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-session-ops-")));
after(() => rmSync(root, { recursive: true, force: true }));
const ok = (result: unknown) => JSON.stringify({ result }), sleep = async () => {}, wrong = async () => assert.fail("wrong runner");
const kitFor = ({ pi }: ReturnType<typeof fakePi>, cfg: Partial<Config>) => createKit(pi, { run: wrong, stateDir: root, ...cfg } as Config);
const workspace = { workspace_id: "wA", label: "Alpha" }, bare = { shell_pid: 7, foreground_processes: [{ pid: 7 }] };
const old = { pane_id: "old", tab_id: "first", workspace_id: "wA", tokens: { sb_role: "main" } };
const made = { tab: { tab_id: "second" }, root_pane: { pane_id: "new" } };
const card = { type: "action", lang: "en", happened: "Ready", do: "Check", from: { id: "sender", name: "docs", role: "main", workspace: "Alpha", tab: "docs" } };
const waits = { ok: true, towers: [{ ...workspace, workspace: "wA", waits: [{ id: "W1", state: "open", at: new Date().toISOString(), text: "Check", card }] }] };

// The same recorder sees raw calls and injected methods; neither can silently fall back to the other.
function writes(inject: boolean, send = () => Promise.resolve("not JSON")) {
	const calls: unknown[][] = [], receivers: unknown[] = [];
	const run: HerdrRun = function(this: unknown, ...args) { calls.push(args); receivers.push(this); return send(); };
	const terminal = inject ? {
		closePane(...args: [string]) { calls.push(["closePane", ...args]); receivers.push(this); return send(); },
		focusTab(...args: [string]) { calls.push(["focusTab", ...args]); receivers.push(this); return send(); },
	} : undefined;
	return { run, terminal, check(receiver: unknown, ...commands: string[][]) {
		assert.deepEqual(calls, commands.map(args => !inject ? [args] : [args[0] === "pane" ? "closePane" : "focusTab", args[2]]));
		for (const self of receivers) assert.equal(self, terminal ?? receiver);
	} };
}

for (const inject of [false, true]) {
	const route = inject ? "injected terminal" : "default Herdr";
	test(`${route}: shutdown schedules the captured environment's pane on the live exit helper, before stopping presence`, async () => {
		for (const kind of ["close", "tower", "keep", "member", "reload", "run", "missing"]) {
			const pi = fakePi("session"), env: NodeJS.ProcessEnv = { HERDR_PANE_ID: "initial" }, events: unknown[] = [];
			const kit = kitFor(pi, { env, later: () => assert.fail("early capture") });
			kit.s.isTower = kind === "tower" || kind === "keep";
			if (!["tower", "member"].includes(kind)) kit.s.closing = { keepPane: kind === "keep" };
			const terminal = inject ? { closePaneAfterExit(...args: unknown[]) { events.push([this === terminal, ...args]); } } : undefined;
			const deps = { terminal, runMode: { mode: kind === "run" ? "run" : "normal" }, roles: { forget() {}, markEnded() {} },
				presence: { stop: () => events.push("stop"), settled: sleep }, guard: { stop() {} }, integration: { stop() {} } };
			registerSession(kit, deps as unknown as Parameters<typeof registerSession>[1]);
			kit.cfg.later = function(...args) { events.push([this === kit.cfg, ...args]); };
			kit.cfg.env = { HERDR_PANE_ID: "other" };
			env.HERDR_PANE_ID = kind === "missing" ? undefined : "self";
			await pi.emit("session_shutdown", { reason: kind === "reload" ? "reload" : "quit" });
			const scheduled = [true, process.pid, inject ? "self" : ["pane", "close", "self"]];
			assert.deepEqual(events, kind === "run" ? [] : ["close", "tower"].includes(kind) ? [scheduled, "stop"] : ["stop"], kind);
		}
	});

	test(`${route}: head, wait, joined tower and linked resident focus only the chosen tab through the current config`, async () => {
		const pi = fakePi("boss"), r = writes(inject), joined: string[] = [];
		const kit = kitFor(pi, { env: { LANG: "en_US.UTF-8" }, now: Date.now });
		let command!: (args: string) => Promise<void>, linked = false;
		const ctx = { ...pi.ctx, hasUI: true, ui: { ...pi.ctx.ui, select: async (_: string, options: string[]) => options.find(o => o.startsWith("Switch to")) } };
		pi.pi.registerCommand = (_, spec) => { command = async args => { await spec.handler(args, ctx as unknown as ExtensionCommandContext); }; };
		const deps = { terminal: r.terminal, host: { here: (fn: () => Promise<void>) => fn() }, membership: { joinNet: async () => joined.push("join") },
			reach: { openTower: async () => ({ tab: "viewer" }) }, server: { ask: async ({ cmd }: { cmd: string }) => cmd === "head-open" ? { ok: true, tab: "head" } : waits } };
		registerBoss(kit, deps as unknown as Parameters<typeof registerBoss>[1]);
		const parent = { ...workspace, worktree: { repo_key: "repo" }, tokens: { tower: "tower" } };
		const child = { workspace_id: "sub", worktree: { repo_key: "repo", is_linked_worktree: true } };
		kit.cfg.run = function(...args) {
			if (args[0][1] === "focus") return r.run.apply(this, args);
			return Promise.resolve(ok({ pane: { workspace_id: linked ? "sub" : "wA" }, workspaces: [parent, child], tabs: [{ tab_id: "raiser", label: "docs" }],
				panes: [{ agent: "pi", agent_session: { value: "x_tower.jsonl" }, tokens: { sb_role: "tower" }, tab_id: "resident" }] }));
		};
		await command("head");
		await command("wait");
		await command("tower");
		linked = true;
		await command("tower");
		assert.deepEqual(joined, ["join"]);
		r.check(kit.cfg, ...["head", "raiser", "viewer", "resident"].map(tab => ["tab", "focus", tab]));
	});

	test(`${route}: a local run's wait card switches to the raiser's tab`, async t => {
		const world = new World(), r = writes(inject), other = world.herdr.runFor("wA:p1");
		t.after(() => world.stopAll());
		const runSide = { terminal: r.terminal, ask: async ({ cmd }: Record<string, unknown>) => {
			if (cmd === "claim") return { ok: true, kind: "local", token: "token", run: "run", workspace: "wA", identity: "tower", label: "Alpha", brief: "brief" };
			return cmd === "boss-waits" ? waits : { ok: true, face: "face" };
		} };
		let receiver: Config | undefined;
		const run: HerdrRun = function(this: Config, ...args) {
			if (args[0][1] !== "focus") return other(args[0]);
			receiver = this;
			return r.run.apply(this, args);
		};
		const agent = world.agent({ id: "run", pane: "wA:p1", tab: "wA:t1", ui: true, env: { LANG: "en_US.UTF-8" }, deps: { runSide, run } });
		agent.flags.set("sb-run", "run");
		await agent.start();
		const done = agent.command("wait");
		await until(() => agent.dialogs.length, "card");
		const dialog = agent.dialogs[0]!;
		dialog.settle((dialog.second as string[]).find(o => o.startsWith("Switch to")));
		await done;
		r.check(receiver, ["tab", "focus", "wA:t2"]);
		if (!inject) assert.equal(receiver?.runSide, runSide);
	});

	test(`${route}: dead panes capture the runner at construction, refuse unmarked panes and propagate close errors`, async () => {
		const error = new Error("not closed"), r = writes(inject, () => Promise.reject(error));
		const run: HerdrRun = function(this: unknown, ...args) {
			if (args[0][1] === "close") return r.run.apply(this, args);
			return Promise.resolve(ok({ panes: [old, { ...old, pane_id: "shell", tokens: {} }], workspaces: [workspace], process_info: bare }));
		};
		const env = { run, terminal: r.terminal, stateDir: root, now: Date.now, here: () => ({ workspace: "wA", pane: "tower" }), sessions: async () => [], platform: "linux" as const };
		const dead = createDeadPanes(env);
		env.run = wrong;
		await assert.rejects(dead.close("shell"), /no mark/);
		await assert.rejects(dead.close("old"), e => e === error);
		r.check(undefined, ["pane", "close", "old"]);
	});

	test(`${route}: a successor's cleanup uses its captured runner; only a synchronous throw replaces the failure`, async () => {
		for (const sync of [false, true]) {
			const failure = new Error("mark failed"), cleanup = new Error("close failed");
			const r = writes(inject, () => { if (sync) throw cleanup; return Promise.reject(cleanup); });
			const run: HerdrRun = function(this: unknown, ...args) {
				if (args[0][1] === "create") return Promise.resolve(ok(made));
				if (args[0][1] === "report-metadata") { env.run = wrong; throw failure; }
				return r.run.apply(this, args);
			};
			const env = { run, terminal: r.terminal, sleep, workspaceId: "wA", cwd: root, stateDir: root, sessions: wrong, send: wrong };
			await assert.rejects(openSuccessor(env, { from: { id: "previous", name: "previous" }, handoff: "text", reason: "reason" }), e => e === (sync ? cleanup : failure));
			r.check(undefined, ["pane", "close", "new"]);
		}
	});

	test(`${route}: a failed revive closes its new pane, a successful one re-reads the runner after proving the old pane bare`, async () => {
		for (const fail of [true, false]) {
			const stateDir = mkdtempSync(join(root, "revive-")), session = "aabbccdd", file = join(stateDir, `x_${session}.jsonl`), at = Date.now() - 120_000;
			mkdirSync(join(stateDir, "roles"));
			writeFileSync(file, JSON.stringify({ type: "session", id: session, cwd: root }) + "\n");
			utimesSync(file, at / 1000, at / 1000);
			writeFileSync(recordPath(stateDir, file), JSON.stringify({ at, file, role: "main", pane: "old", tab: "first", workspace: "wA", openedBy: "caller" }));
			const r = writes(inject), failure = new Error("start failed");
			let started = false;
			const run: HerdrRun = function(this: unknown, ...args) {
				if (args[0][1] === "close" && fail) return r.run.apply(this, args);
				if (args[0][1] === "start") { started = true; if (fail) { env.run = wrong; throw failure; } }
				if (args[0][1] === "process-info") env.run = r.run;
				return Promise.resolve(ok({ ...made, workspaces: [workspace], panes: [old, ...(started ? [{ ...old, tab_id: "second", pane_id: "new" }] : [])], process_info: bare }));
			};
			const env = { run, terminal: r.terminal, stateDir, sleep, workspaceId: "wA", cwd: root, sessionsRoot: stateDir, tower: () => ({ id: "tower", name: "tower" }),
				sessions: async () => started ? [{ id: session, herdrLocation: { paneId: "new", status: "current" } }] : [], send: async () => ({ status: "sent" }) };
			const revived = reviveMain(env, { session, reason: "finish" });
			if (fail) await assert.rejects(revived, e => e === failure);
			else assert.equal((await revived).closedOld, "first");
			r.check(fail ? undefined : env, ["pane", "close", fail ? "new" : "old"]);
		}
	});

	test(`${route}: restore, rescue and close-out use the live receiver, then wait for disappearance before continuing`, async t => {
		const slot = Symbol.for("pi-subagents/runtime"), g = globalThis as Record<symbol, unknown>, saved = g[slot];
		g[slot] = { runningSubagents: new Map() };
		t.after(() => { if (saved === undefined) delete g[slot]; else g[slot] = saved; });
		for (const flow of ["restore", "rescue", "stop"]) {
			const dir = mkdtempSync(join(root, "child-")), file = join(dir, "x_main.jsonl"), session = join(dir, "x_kid.jsonl"), art = join(dir, "artifacts", "main");
			mkdirSync(join(art, "subagent-activity"), { recursive: true });
			mkdirSync(join(art, "subagent-scripts"));
			writeFileSync(join(art, "subagent-activity", "kid.json"), "{}");
			writeFileSync(join(art, "subagent-scripts", "test-kid.sh"), `# Session: ${session}\n# Surface: kid-pane\n`);
			const pane = { pane_id: "kid-pane", agent: "pi", agent_status: "idle", agent_session: { value: session }, terminal_id: "now" };
			const events: unknown[] = [];
			let gone = false;
			const r = writes(inject, async () => {
				if (flow === "rescue") events.push(readRecord(file).runs.kid?.state);
				events.push("close");
				return "";
			});
			const run: HerdrRun = function(this: unknown, ...args) {
				if (args[0][1] === "close") return r.run.apply(this, args);
				return Promise.resolve(ok({ panes: gone ? [] : [pane], process_info: { foreground_processes: [{ argv0: "pi" }] } }));
			};
			const deps = { run: wrong as HerdrRun, terminal: r.terminal, file: () => file, stateDir: dir, now: Date.now, active: () => true, tell() {}, windows: false, platform: "linux",
				sleep: async (ms: number) => { events.push(ms); gone = true; }, type: "sb", entries: () => [{ type: "custom", customType: "sb", data: { seen: "kid", terminal: "before" } }],
				launcher: () => undefined, sessions: wrong, send: wrong, remember: (data: unknown) => events.push(data), resume: () => events.push("resume"), tracked: () => new Set<string>(), cancel: wrong, mark() {} };
			const watcher = restored(deps), rescue = createRescue(deps);
			deps.run = run;
			if (flow === "restore") {
				await watcher.poll();
				assert.deepEqual(events, []);
				await watcher.poll();
				assert.deepEqual(events, [{ closing: "kid" }, "close", 250, "resume", { resumed: "kid" }]);
			} else if (flow === "rescue") {
				updateRecord(file, rec => {
					rec.runs.kid = { state: "offered", file: session, pane: "kid-pane", name: "kid", at: "t", to: "main" };
					rec.notes.kid = { pane: "kid-pane", terminal: "before" };
				});
				assert.equal(await rescue.call({ sessionPath: session }), undefined);
				assert.deepEqual(events, ["adopting", "close", 250]);
			} else {
				const row: CloseoutRun & { stop: "close-pane" } = { id: "kid", name: "kid", session, state: "restored", pane: "kid-pane", stop: "close-pane" };
				assert.equal(await stopRun(deps, row), true);
				assert.equal(row.outcome, "pane closed");
				assert.deepEqual(events, ["close", 250]);
			}
			r.check(deps, ["pane", "close", "kid-pane"]);
		}
	});
}

test("a synchronous failure to schedule the close is reported and shutdown continues", async t => {
	const pi = fakePi("session"), events: string[] = [];
	const kit = kitFor(pi, { env: { HERDR_PANE_ID: "self", STRAW_BOSS_ROLE: "tower" }, later() { throw new Error("missing executable"); } });
	const deps = { runMode: { mode: "normal" }, roles: { markEnded() {} }, presence: { stop() {}, settled: async () => events.push("settled") }, guard: { stop() {} }, integration: { stop() {} } };
	registerSession(kit, deps as unknown as Parameters<typeof registerSession>[1]);
	t.mock.method(process.stderr, "write", (text: string) => { events.push(text); return true; });
	await pi.emit("session_shutdown", { reason: "quit" });
	assert.deepEqual(events, ["straw-boss: the pane was not closed: missing executable\n", "settled"]);
});

test("session and host workflows never construct a pane close or tab focus command", () => {
	const files = ["boss", "runmode", "towerview", "session", "deadpane", "restored", "reviver", "host/rescue", "host/run-stop"];
	const leaks = files.flatMap(file => {
		const source = readFileSync(new URL(`../src/${file}.ts`, import.meta.url), "utf8");
		return [...source.matchAll(/["'`]pane["'`]\s*,\s*["'`]close["'`]|["'`]tab["'`]\s*,\s*["'`]focus["'`]/g)].map(m => `${file}: ${m[0]}`);
	});
	assert.deepEqual(leaks, []);
});
