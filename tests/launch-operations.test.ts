import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { childRevive, type Entry } from "../src/childrevive.ts";
import { createCloser } from "../src/closer.ts";
import { type HerdrRun, TOWER_LABEL } from "../src/herdr.ts";
import { opener } from "../src/opener.ts";
import { createOpenings } from "../src/openings.ts";
import { createSpawn } from "../src/spawn.ts";
import { createKit, type Config } from "../src/state.ts";
import { herdrOperations } from "../src/terminal/herdr.ts";
import { createTower } from "../src/tower.ts";
import { ensureTower } from "../src/towertab.ts";
import { fakePi } from "./host-fake.ts";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-launch-"))), dir = join(home, "my project");
mkdirSync(dir);
after(() => rmSync(home, { recursive: true, force: true }));
const sleep = async () => {}, live = async () => false, ok = (result: unknown) => JSON.stringify({ result });
const workspace = { workspace_id: "base", label: "Base" }, lead = { pane_id: "lead", tab_id: "tab", cwd: dir, tokens: { sb_role: "main" } };
const made = { workspace: { workspace_id: "new" }, root_pane: { pane_id: "root" }, tab: { tab_id: "first" } };
const create = ["workspace", "create", "--cwd", dir, "--label", "Wanted", "--no-focus", "--env", "STRAW_BOSS_ROLE=member"];
const split = ["pane", "split", "lead", "--direction", "right", "--cwd", dir, "--no-focus"];
const operations = /^(workspace (create|close)|pane (split|close)|tab close)$/;

// Record only the operations under test. A supplied adapter must get every one, not the workflow's runner.
function route(inject: boolean, transport: HerdrRun, other: HerdrRun) {
	const calls: Parameters<HerdrRun>[] = [], receivers: unknown[] = [], leaks: string[][] = [];
	const record: HerdrRun = function(this: unknown, ...args) {
		calls.push(args);
		receivers.push(this);
		return transport(...args);
	};
	const run: HerdrRun = function(this: unknown, ...args) {
		if (!operations.test(args[0].slice(0, 2).join(" "))) return other(...args);
		if (inject) leaks.push(args[0]);
		return record.apply(this, args);
	};
	return { deps: { run, terminal: inject ? herdrOperations(record) : undefined }, check(...expected: Parameters<HerdrRun>[]) {
		assert.deepEqual(calls, expected);
		assert.deepEqual(receivers, expected.map(() => undefined));
		assert.deepEqual(leaks, []);
	} };
}

for (const inject of [false, true]) {
	const path = inject ? "injected terminal" : "default Herdr";
	test(`${path}: a new base records Herdr's label, falling back only on a nullish label`, async () => {
		for (const label of ["Given", "", null, undefined]) {
			const openings = createOpenings(), deploy = "test-open";
			const r = route(inject, async () => ok({ ...made, workspace: { ...made.workspace, label } }), async () => ok({ workspaces: [], panes: [{ pane_id: "root", tokens: { sb_role: "member" } }] }));
			const deps = { ...r.deps, home, live, sleep, openings }, spawn = createSpawn(deps);
			deps.run = async () => assert.fail("spawn must capture its runner");
			const reply = await spawn(["open", "base"], { dir, label: "Wanted", deploy });
			assert.deepEqual(reply, { status: 200, body: { workspace: "new", tab: "first", pane: "root" } });
			assert.deepEqual(openings.get(deploy), { workspace: "new", tab: "first", pane: "root", dir, label: label ?? "Wanted", delivery: "none" });
			r.check([create, undefined]);
		}
	});

	test(`${path}: failed starts close only the new base, split, member pane or main pane, not the tab`, async () => {
		for (const kind of ["base", "split", "member", "main"] as const) {
			const r = route(inject, async args => {
				if (args[1] === "close") throw new Error("cleanup failed");
				return ok(args[1] === "split" ? { pane: { pane_id: "side" } } : made);
			}, async args => {
				if (args[1] === "start") throw new Error("start failed");
				return ok({ ...made, workspaces: [{ ...workspace, tokens: { tower: "holder" } }], panes: [lead] });
			});
			const spawn = createSpawn({ ...r.deps, home, sleep, live: async () => kind === "main" });
			const reply = await spawn(["open", kind === "split" ? "member" : kind], { workspace: "base", dir, label: "Wanted", tab: kind === "split" ? "tab" : undefined });
			assert.deepEqual(reply, { status: 502, body: { error: "open_failed", reason: "start failed", step: "start" } });
			if (kind === "base") r.check([create, undefined], [["workspace", "close", "new"]]);
			else if (kind === "split") r.check([[...split, "--env", "STRAW_BOSS_ROLE=member"], undefined], [["pane", "close", "side"]]);
			else r.check([["pane", "close", "root"]]);
		}
	});

	test(`${path}: batch close ignores rejected closes, but reports synchronous throws before forgetting`, async () => {
		for (const kind of ["tab", "base"]) for (const failure of ["throw", "reject", "none"]) {
			const forgotten: string[] = [];
			const r = route(inject, () => {
				if (failure === "throw") throw new Error("sync");
				return failure === "reject" ? Promise.reject(new Error("gone")) : Promise.resolve("not JSON");
			}, async () => ok({ panes: [lead] }));
			let present = true;
			const close = createCloser({ ...r.deps, sleep, me: () => "self", forget: id => forgotten.push(id),
				sessions: async () => present ? [{ id: "one", herdrLocation: { paneId: "lead", status: "ok" } }] : [],
				ask: async () => { present = false; return { accepted: true }; } });
			const reply = await close(kind, { workspace: "base", tab: "tab" });
			assert.deepEqual(reply, failure === "throw" ? { status: 502, body: { error: "close_failed", reason: "sync" } } : { status: 200, body: { closed: 1 } });
			assert.deepEqual(forgotten, failure === "throw" ? [] : ["one"]);
			r.check([kind === "tab" ? ["tab", "close", "tab"] : ["workspace", "close", "base"]]);
		}
	});

	test(`${path}: opener captures run per request, not at construction or after a failed mark`, async () => {
		const failure = new Error("mark failed"), wrong = async () => assert.fail("wrong runner");
		const r = route(inject, async () => { throw new Error("cleanup failed"); }, async args => {
			if (args[1] === "report-metadata") { env.run = wrong; throw failure; }
			return ok({ ...made, panes: [], workspaces: [workspace] });
		});
		const env = { ...r.deps, run: wrong as HerdrRun, sleep, workspaceId: "base", cwd: dir, sessions: async () => [{ id: "one" }], send: wrong, tower: () => ({ id: "t", name: "tower" }) };
		const open = opener(env);
		env.run = r.deps.run;
		await assert.rejects(open({ sender: "one", request: "go" }), e => e === failure);
		r.check([["pane", "close", "root"]]);
	});

	test(`${path}: on a wait error a new tower closes its pane; a reused one closes only extra bare panes`, async () => {
		for (const reuse of [false, true]) {
			const failure = new Error("wait failed"), order: string[] = [];
			const tabs = ["kept", "extra"].map(tab_id => ({ tab_id, label: TOWER_LABEL }));
			const r = route(inject, async () => { order.push("close"); throw new Error("gone"); }, async args => {
				if (args[1] === "start") order.push("start");
				return ok({ ...made, workspaces: [workspace], tabs: reuse ? tabs : [], panes: reuse ? tabs.map(t => ({ tab_id: t.tab_id, pane_id: `p-${t.tab_id}`, cwd: dir })) : [] });
			});
			await assert.rejects(ensureTower({ ...r.deps, live, moveFirst: async () => { order.push("move"); }, sleep: async () => { throw failure; } }, workspace, dir), e => e === failure);
			assert.deepEqual(order, reuse ? ["move", "close", "start"] : ["move", "start", "close"]);
			r.check([["pane", "close", reuse ? "p-extra" : "root"]]);
		}
	});

	test(`${path}: a yielding resident tower closes only its own pane and propagates a rejected close`, async () => {
		const failure = new Error("close failed"), order: string[] = [];
		const r = route(inject, async () => { order.push("close"); throw failure; }, async args => {
			if (args.includes("--clear-token")) order.push("clear");
			return ok({ pane: { ...lead, workspace_id: "base" }, workspaces: [workspace], panes: [{ pane_id: "rival", tab_id: "earlier", agent: "pi", tokens: { sb_role: "tower" } }] });
		});
		const cfg: Partial<Config> = { env: {}, stateDir: home, run: r.deps.run, sleep };
		const kit = createKit(fakePi("tower").pi, cfg as Config);
		kit.s.saved.tower = true;
		const channel: Partial<typeof kit.s.c> = { listSessions: async () => [] };
		kit.s.c = channel as typeof kit.s.c;
		const deps = { terminal: r.deps.terminal, membership: { connect() {}, connected: sleep }, roles: { forget: () => order.push("forget") }, reach: { handOver: async () => ({ resident: true }) } };
		const start = createTower(kit, deps as unknown as Parameters<typeof createTower>[1]);
		kit.cfg.run = async () => assert.fail("tower must capture its runner");
		await assert.rejects(start(), e => e === failure);
		assert.deepEqual(order, ["clear", "forget", "close"]);
		r.check([["pane", "close", "lead"]]);
	});
}

test("child recovery re-reads the runner for a plain split and again as a method for cleanup", async () => {
	const scripts = join(home, "artifacts", "launcher", "subagent-scripts"), child = join(home, "old_child.jsonl");
	mkdirSync(scripts, { recursive: true });
	writeFileSync(child, `${JSON.stringify({ type: "session", id: "child", cwd: dir })}\n{"type":"message"}\n`);
	writeFileSync(join(scripts, "test-child.sh"), `# Session: ${child}\npi --session 'old_child.jsonl'; echo '__SUBAGENT_DONE_'$?'__'\n`);
	for (const inject of [false, true]) {
		let now = Date.now() + 120_000;
		const entries: Entry[] = [{ type: "custom_message", id: "death", customType: "subagent_result", details: { sessionFile: child, exitCode: 1 } }];
		const calls: Parameters<HerdrRun>[] = [], receivers: unknown[] = [], steps: unknown[] = [];
		const replaced: HerdrRun = function(this: unknown, ...args) {
			if (args[0][1] === "list") return Promise.resolve(ok({ panes: [{ pane_id: "other", agent_session: { value: child } }] }));
			receivers.push(this);
			calls.push(args);
			return Promise.reject(new Error("gone"));
		};
		const run: HerdrRun = function(this: unknown, ...args) {
			if (args[0][1] === "list") return Promise.resolve(ok({ panes: [lead] }));
			if (args[0][1] === "rename") { deps.run = replaced; return Promise.resolve(""); }
			receivers.push(this);
			calls.push(args);
			return Promise.resolve(ok({ pane: { pane_id: "side" } }));
		};
		const terminal = { async splitPane(pane: string, cwd: string) { calls.push([["split", pane, cwd]]); return "side"; },
			async closePane(pane: string) { calls.push([["close", pane]]); throw new Error("gone"); } };
		const deps = { terminal: inject ? terminal : undefined, run, sleep, now: () => now, file: () => join(home, "launcher.jsonl"), entries: () => entries,
			pane: () => "lead", sessions: async () => [], active: () => true, type: "sb", deliver() {}, tell() {},
			remember: (data: Record<string, unknown>) => steps.push((data.workerRevive as { step: string }).step) };
		const watcher = childRevive(deps);
		await watcher.poll();
		assert.deepEqual(calls, []);
		now += 61_000;
		await watcher.poll();
		assert.deepEqual(steps, ["reviving", "reviving", "skipped"]);
		assert.deepEqual(calls, inject ? [[["split", "lead", dir]], [["close", "side"]]] : [[split, undefined], [["pane", "close", "side"]]]);
		assert.deepEqual(receivers, inject ? [] : [undefined, deps]);
	}
});

for (const missing of ["workspace", "root_pane", "tab", "bad JSON"]) {
	test(`open/base: ${missing} fails before cleanup or recording`, async () => {
		const openings = createOpenings(), r = route(false, async () => missing === "bad JSON" ? "invalid" : ok({ ...made, [missing]: undefined }), async () => ok({ workspaces: [] }));
		const reply = await createSpawn({ ...r.deps, sleep, home, live, openings })(["open", "base"], { dir, label: "Wanted", deploy: "missing-id" });
		assert.equal(reply.status, 502);
		assert.equal((reply.body as { step: string }).step, "create");
		if (missing === "bad JSON") assert.match(JSON.stringify(reply.body), /returned invalid JSON: invalid/);
		assert.equal(openings.get("missing-id"), undefined);
		r.check([create, undefined]);
	});
}

test("launch and recovery callers leave terminal mutation commands to the adapter", () => {
	const files = ["spawn", "opener", "closer", "towertab", "tower", "childrevive"];
	const leaks = files.flatMap(file => {
		const source = readFileSync(new URL(`../src/${file}.ts`, import.meta.url), "utf8");
		return [...source.matchAll(/["'`](workspace|pane|tab)["'`]\s*,\s*["'`](create|split|close)["'`]/g)]
			.filter(([, group, command]) => operations.test(`${group} ${command}`)).map(m => `${file}: ${m[0]}`);
	});
	assert.deepEqual(leaks, []);
});
