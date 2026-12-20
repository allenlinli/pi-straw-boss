import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type HerdrRun, TOWER_LABEL } from "../src/herdr.ts";
import { makeBase, readDesk } from "../src/server/desk.ts";
import { makeHead } from "../src/server/head.ts";
import { openTowerFor } from "../src/server/opentower.ts";
import { slotOf } from "../src/server/record.ts";
import { herdrOperations } from "../src/terminal/herdr.ts";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-operations-")));
after(() => rmSync(home, { recursive: true, force: true }));
const agentDir = join(home, ".pi", "agent"), project = join(home, "-project name");
mkdirSync(project);
const ctx = { slot: slotOf(home, { HOME: home }), now: () => 42 };
const created = { workspace: { workspace_id: "w4" }, tab: { tab_id: "w4:t2" }, root_pane: { pane_id: "w4:p3" } };
const rename = ["tab", "rename", "w4:t2", TOWER_LABEL], close = ["workspace", "close", "w4"];
const ensure = async () => { throw new Error("unexpected ensure"); };
const open = {
	desk: (run: HerdrRun) => makeBase(run, ctx, project, "My desk"),
	project: (run: HerdrRun) => openTowerFor({ home, agentDir, run, ensure, now: ctx.now }, project, undefined, "new"),
	head: (run: HerdrRun) => makeHead({ run, env: { PI_CODING_AGENT_DIR: agentDir }, id: "head", api: async () => {}, log: { line() {}, hide() {} } }),
};

test("a missing workspace, tab or pane fails at the caller's original cleanup boundary", async () => {
	for (const [name, make] of Object.entries(open)) {
		for (const missing of ["workspace", "tab", "root_pane"] as const) {
			const calls: string[][] = [], reply: Partial<typeof created> = { ...created };
			delete reply[missing];
			await assert.rejects(make(async args => {
				calls.push(args);
				return JSON.stringify({ result: reply });
			}), TypeError);
			const cleanup = name !== "head" && missing !== "workspace";
			assert.deepEqual(calls.slice(1), cleanup ? (missing === "tab" ? [close] : [rename, close]) : [], `${name}: ${missing}`);
		}
	}
});

test("a failed desk mark closes only the new workspace; a rejected close cannot replace the failure", async () => {
	const calls: string[][] = [], failure = new Error("mark refused");
	await assert.rejects(open.desk(async (args, timeout) => {
		assert.equal(timeout, undefined);
		calls.push(args);
		if (args[1] === "report-metadata") throw failure;
		if (args[1] === "close") throw new Error("close refused");
		return JSON.stringify({ result: created });
	}), e => e === failure);
	assert.deepEqual(calls, [["workspace", "create", "--cwd", project, "--label", "My desk", "--no-focus"], rename,
		["pane", "report-metadata", "w4:p3", "--source", "straw-boss", "--ttl-ms", "600000", "--token", "sb_role=tower"], close]);
	assert.equal(readDesk(ctx.slot), undefined);
});

test("an injected workspace operation gets the chosen root and label; the opener alone compensates a failed ensure", async () => {
	const events: unknown[] = [], failure = new Error("cannot ensure");
	const deps = { home, agentDir, now: ctx.now,
		run: async (args: string[]) => { events.push(args); return JSON.stringify({ result: created }); },
		workspaces: {
			async createWorkspace(cwd: string, label: string) { events.push([cwd, label]); return { workspace: "w4", tab: "w4:t2", pane: "w4:p3" }; },
			async closeWorkspace(workspace: string) { events.push(workspace); },
		},
		ensure: async (request: unknown) => { events.push(request); throw failure; },
	};
	await assert.rejects(openTowerFor(deps, project, undefined, "new"), e => e === failure);
	assert.deepEqual(events, [[project, "w-project name"], rename,
		["pane", "report-metadata", "w4:p3", "--source", "straw-boss", "--ttl-ms", "600000", "--token", "sb_role=tower"],
		{ workspace: "w4", pane: "w4:p3", cwd: project, made: { pane: "w4:p3", at: 42 } }, "w4"]);
});

test("the adapter uses the supplied runner and its deadline, splits on the right, and never parses a close", async () => {
	const calls: Parameters<HerdrRun>[] = [];
	const terminal = herdrOperations((...args) => {
		calls.push(args);
		return Promise.resolve(args[0][1] === "close" ? "not JSON" : JSON.stringify({ result: { pane: { pane_id: "new" } } }));
	});
	assert.equal(await terminal.splitPane("lead", project), "new");
	await terminal.closePane("new");
	await terminal.closeWorkspace("w4");
	assert.deepEqual(calls, [
		[["pane", "split", "lead", "--direction", "right", "--cwd", project, "--no-focus"], undefined],
		[["pane", "close", "new"]], [["workspace", "close", "w4"]],
	]);
});

test("the adapter neither repairs absent ids nor accepts a missing split pane or invalid JSON", async () => {
	const terminal = herdrOperations(async () => JSON.stringify({ result: { workspace: {}, tab: {}, root_pane: {}, pane: {} } }));
	const { workspace, tab, pane } = await terminal.createWorkspace(project, "desk");
	assert.deepEqual([workspace, tab, pane, await terminal.splitPane("lead", project)], [undefined, undefined, undefined, undefined]);
	await assert.rejects(herdrOperations(async () => '{"result":{}}').splitPane("lead", project), TypeError);
	await assert.rejects(herdrOperations(async () => "bad").splitPane("lead", project), /herdr pane split lead .* returned invalid JSON: bad/);
});

test("a transport failure reaches each caller unchanged, with no retry or implicit cleanup", async () => {
	const failure = new Error("transport lost"), calls: string[][] = [];
	const terminal = herdrOperations({ run: async args => { calls.push(args); throw failure; } });
	await assert.rejects(terminal.createWorkspace(project, "desk"), e => e === failure);
	await assert.rejects(terminal.closeWorkspace("w4"), e => e === failure);
	await assert.rejects(terminal.splitPane("lead", project), e => e === failure);
	await assert.rejects(terminal.closePane("new"), e => e === failure);
	assert.deepEqual(calls.map(args => args.slice(0, 2)), [["workspace", "create"], ["workspace", "close"], ["pane", "split"], ["pane", "close"]]);
});

test("the server leaves workspace creation and closure, and pane splitting and closure, to the terminal adapter", () => {
	const files = ["desk", "head", "opentower", "runstart", "runend", "panecli", "towerseat", "towerstart", "towers", "towerstow"];
	const leaks = files.flatMap(file => {
		const source = readFileSync(new URL(`../src/server/${file}.ts`, import.meta.url), "utf8");
		const commands = /["'`]workspace["'`]\s*,\s*["'`](?:create|close)["'`]|["'`]pane["'`]\s*,\s*["'`](?:split|close)["'`]/g;
		return [...source.matchAll(commands)].map(m => `${file}: ${m[0]}`);
	});
	assert.deepEqual(leaks, []);
});
