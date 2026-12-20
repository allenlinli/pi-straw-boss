import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { survey } from "../src/closeall.ts";
import { createDeadPanes, WINDOWS_REFUSAL } from "../src/deadpane.ts";
import { type HerdrCall, type HerdrRun, result } from "../src/herdr.ts";
import { readers } from "../src/history.ts";
import { idleShellPids } from "../src/hygiene.ts";
import { shapeOf } from "../src/host/run-stop.ts";
import { createOperate } from "../src/operateseam.ts";
import { orphans } from "../src/orphan.ts";
import { restored } from "../src/restored.ts";
import { processReader, resultProcesses, socketProcessReader } from "../src/terminal/herdr-processes.ts";
import { processReaderContract } from "./process-reader-contract.ts";

const pane = "wA:p1", command = ["pane", "process-info", "--pane", pane];
const reply = (process_info: unknown) => JSON.stringify({ result: { process_info } });
const list = (foreground_processes: unknown) => reply({ foreground_processes });
const gone = new Error("pane gone");
const throws: HerdrRun = () => { throw gone; }, rejects: HerdrRun = () => Promise.reject(gone);
const unknown: HerdrRun[] = [throws, rejects, async () => "{", async () => "null", async () => "{}", async () => reply(undefined), async () => reply({}), async () => list(null)];

test("the eight session clients neither issue process-info commands nor unwrap process_info", () => {
	const clients = ["orphan", "restored", "reviver", "deadpane", "hygiene", "closeall", "host/run-stop", "operateseam"];
	const leaks = clients.filter((file) => /["']process-info["']|`process-info`\s*,|\bprocess_info\b/.test(readFileSync(new URL(`../src/${file}.ts`, import.meta.url), "utf8")));
	assert.deepEqual(leaks, []);
});

processReaderContract("Herdr CLI", (answer) => processReader({ run: (...args) => {
	assert.deepEqual(args, [command]);
	return answer(args[0][3]!).then((facts) => facts === "unreadable" ? "{" : reply(facts));
} }));

processReaderContract("Herdr socket", (answer) => socketProcessReader((...args) => {
	assert.deepEqual(args, ["pane.process_info", { pane_id: pane }]);
	return answer(String(args[1].pane_id)).then((facts) => facts === "unreadable"
		? { get process_info() { throw new SyntaxError("unreadable"); } }
		: { process_info: facts });
}));

test("raw reads keep JSON.parse failures; result reads name the command and at most 200 characters of its output", async () => {
	for (const text of ["{".repeat(204), "null"]) {
		const run = async () => text;
		await assert.rejects(processReader({ run })(pane), text === "null" ? TypeError : SyntaxError);
		const expected = { message: `herdr pane process-info --pane ${pane} returned invalid JSON: ${text.slice(0, 200)}` };
		await assert.rejects(result(run, command), expected);
		for (const mode of ["optional", "required"] as const) await assert.rejects(resultProcesses(run, pane, mode), expected);
	}
	for (const text of ["{}", '{"result":null}']) {
		const run = async () => text;
		assert.equal(await processReader({ run })(pane), undefined);
		assert.equal(await resultProcesses(run, pane, "optional"), undefined);
		await assert.rejects(processReader({ run }, "required")(pane), TypeError);
		await assert.rejects(resultProcesses(run, pane, "required"), TypeError);
	}
	const run = async () => reply(undefined);
	assert.equal(await processReader({ run }, "required")(pane), undefined);
	assert.equal(await resultProcesses(run, pane, "required"), undefined);
});

test("close-out needs script argv or proof of a plain pi, never just a matching name on Windows", async () => {
	const script = "job.sh", calls: string[][] = [];
	const check = (run: HerdrRun, windows = false) => shapeOf((args) => { calls.push(args); return run(args); }, pane, script, windows);
	for (const run of unknown) assert.equal(await check(run), "unknown");
	const group = (second: object) => async () => reply({ foreground_process_group_id: 2.5, foreground_processes: [{ name: "pi", pid: 2.5 }, second] });
	assert.equal(await check(async () => list([])), "unknown");
	assert.equal(await check(group({ name: "pi", pid: 3, argv: ["helper"] })), "plain");
	assert.equal(await check(group({ argv0: "pi", pid: 3, argv: ["helper"] })), "unknown");
	assert.equal(await check(group({ name: "helper" })), "unknown");
	assert.equal(await check(group({ argv: ["helper"] }), true), "unknown");
	assert.equal(await check(group({ argv: ["bash", "/path with spaces/job.sh"] }), true), "script");
	assert.deepEqual(calls, Array(unknown.length + 6).fill(command));
});

const row = { workspace_id: "wA", pane_id: pane, tab_id: "t", tokens: { sb_name: "job" } };
test("an unreadable child foreground neither nudges a run nor proves a restore, even on the second look", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "sb-child-facts-")), art = join(root, "artifacts", "main");
	const host = globalThis as Record<symbol, unknown>, key = Symbol.for("pi-subagents/runtime"), saved = host[key];
	t.after(() => {
		if (saved === undefined) delete host[key]; else host[key] = saved;
		rmSync(root, { recursive: true, force: true });
	});
	host[key] = { runningSubagents: new Map() };
	const child = join(root, "session_kid.jsonl");
	for (const dir of ["subagent-activity", "subagent-scripts"]) mkdirSync(join(art, dir), { recursive: true });
	writeFileSync(join(art, "subagent-activity", "kid.json"), JSON.stringify({ phase: "waiting" }));
	writeFileSync(join(art, "subagent-scripts", "run-kid.sh"), `# Session: ${child}\n# Surface: ${pane}\n`);
	const listing = { ...row, terminal_id: "new", agent_status: "idle", agent: "pi", agent_session: { value: child } };
	for (const answer of [...unknown, async () => list([])]) {
		const calls: string[][] = [], never = () => assert.fail("no child action without foreground proof");
		const deps = {
			run(args: string[]) {
				calls.push(args);
				if (args[1] === "list") return Promise.resolve(JSON.stringify({ result: { panes: [listing] } }));
				return answer(args);
			},
			file: () => join(root, "session_main.jsonl"), type: "boss", entries: () => [{ type: "custom", customType: "boss", data: { seen: "kid", terminal: "old" } }],
			sessions: async () => [{ id: "main" }, { id: "kid", status: "idle", herdrLocation: { paneId: pane, status: "current" } }],
			tell: never, remember: never, send: never,
		};
		const orphan = orphans({ ...deps, me: () => "main" });
		const restore = restored({ ...deps, platform: "linux", active: () => true, launcher: () => undefined, sleep: never, resume: never });
		await orphan.poll(); await orphan.poll();
		await restore.poll(); await restore.poll();
		const panes = ["pane", "list"];
		assert.deepEqual(calls, [panes, panes, command, panes, command, panes, command]);
	}
});

function listings(run: HerdrRun, calls: string[][]): HerdrRun {
	return (args) => {
		calls.push(args);
		if (args[1] !== "list") return run(args);
		return Promise.resolve(JSON.stringify({ result: { workspaces: [{ workspace_id: "wA" }], tabs: [{ tab_id: "t" }], panes: [row] } }));
	};
}

test("close-all: an unknown foreground refuses, an empty one is clear, a non-shell is named", async () => {
	const check = async (run: HerdrRun) => {
		const calls: string[][] = [];
		const answer = await survey(listings(run, calls), "wA", []);
		assert.deepEqual(calls, [["workspace", "list"], ["pane", "list", "--workspace", "wA"], ["tab", "list", "--workspace", "wA"], command]);
		return answer?.reasons;
	};
	for (const run of unknown) assert.deepEqual(await check(run), [`Herdr cannot say what runs in pane ${pane}`]);
	assert.deepEqual(await check(async () => list([])), []);
	assert.deepEqual(await check(async () => list([{ argv0: "-zsh" }, { name: "sh", argv0: "/bin/node" }])), [`pane ${pane} runs node`]);
});

test("hygiene keeps only numeric shell leaders above 1; a failed read discards earlier exemptions and stops the scan", async () => {
	const shell = (pid: unknown, group = pid) => async () => reply({ shell_pid: pid, foreground_process_group_id: group });
	const scan = (answers: HerdrRun[], calls: string[][]) => idleShellPids((args) => {
		calls.push(args);
		if (args[1] === "list") return Promise.resolve(JSON.stringify({ result: { panes: answers.map((_, i) => ({ pane_id: `p${i}` })) } }));
		return answers[Number(args[3]!.slice(1))]!(args);
	}, "wA");
	const answers = [shell(1), shell("2"), shell(2.5), shell(3, 4), async () => "{}", async () => reply({}), shell(7)];
	const calls: string[][] = [], order = [["pane", "list", "--workspace", "wA"], ...answers.map((_, i) => ["pane", "process-info", "--pane", `p${i}`])];
	assert.deepEqual(await scan(answers, calls), [2.5, 7]);
	assert.deepEqual(calls.splice(0), order);
	for (const bad of [throws, rejects, async () => "{"]) {
		await assert.rejects(scan([shell(5), bad, shell(7)], calls), bad === throws || bad === rejects ? gone : /herdr pane process-info --pane p1 returned invalid JSON/);
		assert.deepEqual(calls.splice(0), order.slice(0, 3));
	}
});

test("dead panes: no reads on Windows, no foreground before eligibility, only a matching numeric shell is bare", async (t) => {
	const stateDir = mkdtempSync(join(tmpdir(), "sb-session-facts-"));
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const calls: string[][] = [], env = { sessions: async () => [], here: () => ({ workspace: "wA", pane: "tower" }), stateDir, now: () => 0 };
	const make = (run: HerdrRun, platform: NodeJS.Platform = "linux") => createDeadPanes({ ...env, platform, run: listings(run, calls) });
	await assert.rejects(make(throws, "win32").list(), { message: WINDOWS_REFUSAL });
	assert.deepEqual(calls, []);
	await assert.rejects(make(throws).close("missing"), /No pane missing/);
	assert.deepEqual(calls.splice(0), [["pane", "list"], ["workspace", "list"]]);
	const shell = (pid: unknown) => async () => reply({ shell_pid: pid, foreground_processes: [{ pid }] });
	for (const run of [...unknown, async () => list([]), shell("2")]) {
		await assert.rejects(make(run).close(pane), { message: `Herdr cannot show what runs in ${pane}, so it is not proven dead` });
		assert.deepEqual(calls.splice(0), [["pane", "list"], ["workspace", "list"], command]);
	}
	for (const pid of [1, 2.5]) assert.deepEqual((await make(shell(pid)).list()).map((p) => p.pane), [pane]);
	calls.length = 0;
	const reads: unknown[][] = [];
	const injected = createDeadPanes({ ...env, platform: "linux", run: listings(throws, calls), readProcesses: async (...args) => {
		reads.push(args);
		return { shell_pid: 4, foreground_processes: [{ pid: 4 }] };
	} });
	assert.deepEqual((await injected.list()).map((p) => p.pane), [pane]);
	assert.deepEqual(reads, [[pane, "missing-on-error"]]);
	assert.deepEqual(calls, [["pane", "list"], ["workspace", "list"]]);
});

/** Exercise the flag the real seam gives control; the test never sends input to a terminal. */
async function foreground(call?: HerdrCall) {
	const seam = createOperate({
		call, mirrors: { open() {}, close() {} }, active() {}, net: async () => ({ bases: [] }),
		files: { lookup: () => undefined, workspace: () => [], readers: readers() },
		control: { run: async (_parts, _body, flags) => ({ status: 200, body: { foreground: await flags.foreground!(pane) } }) },
	});
	const session = seam.api.open(() => {});
	try {
		const response = await session.request("POST", ["sessions", "unit", "input"], new URLSearchParams(), { text: "hello" }, { box: false, has: (key) => key === "unit" });
		assert.equal(response.status, 200);
		return response.body;
	} finally { session.stop(); }
}

test("operate uses only the optional socket, suppresses rejection but not a throw or a failed decode", async () => {
	assert.deepEqual(await foreground(), { foreground: false });
	await assert.rejects(foreground(() => { throw gone; }), (e) => e === gone);
	await assert.rejects(foreground(async () => ({ get process_info() { throw gone; } })), (e) => e === gone);
	const pi = { name: "pi" }, one = { foreground_processes: [pi] };
	const yes = { process_info: one };
	for (const value of [gone, undefined, null, {}, { result: yes }, { process_info: {} }, { process_info: { foreground_processes: [] } }, { process_info: { foreground_processes: [pi, pi] } }, yes]) {
		const calls: unknown[][] = [];
		const answer = await foreground(async (...args) => { calls.push(args); if (value === gone) throw gone; return value; });
		assert.deepEqual(calls, [["pane.process_info", { pane_id: pane }]]);
		assert.deepEqual(answer, { foreground: value === yes });
	}
});
