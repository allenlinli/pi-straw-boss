import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { waitForCompletion } from "@weihung1017/maestro/adapters/pi/completion";
import { launchPiSubagent } from "@weihung1017/maestro/adapters/pi/launch";
import { launchOperationsFromSurface } from "@weihung1017/maestro/adapters/pi/launch-operations";
import { shellQuote } from "@weihung1017/maestro/core/shell";
import { isAcquisitionUncertainError } from "@weihung1017/maestro/core/surface-provider";
import { hostSurfaceBinding as binding } from "../src/host/host-surface.ts";
import { noteParent, parentHeader } from "../src/host/parentlink.ts";
import { reviewed, type ReviewStart } from "../src/review/start.ts";

const paneConfig = { mode: "grouped", maxPerTab: 2, direction: "right" } as const;
const parent = { cwd: process.env.HOME!, sessionFile: "parent.jsonl", sessionId: "parent", sessionDir: process.env.HOME! };
const owner = () => binding.createProvider({ backend: "legacy" }, paneConfig, () => "/bin/bash");
const launch = () => binding.createLaunchProvider({ paneConfig, parent,
	modelRegistry: { find: () => undefined, available: () => [], hasConfiguredAuth: () => false, supportedThinkingLevels: () => [], clampThinkingLevel: (_, level) => level },
});
const row = (id: string) => ({ handle: `term_${id}`, executionHostId: "local", worktreeId: "repo::/work", worktreePath: "/work", tabId: "tab",
	leafId: `leaf-${id}`, ptyId: `pty-${id}`, incarnationId: `instance-${id}`, connected: true, writable: true });
const main = row("main"), other = { ...row("other"), tabId: "another" }, child = row("child");

// Exercise the real CLI boundary without a fallback PATH, a terminal or a running service.
function world(t: TestContext) {
	const dir = mkdtempSync(join(parent.cwd, "orca-")), state = join(dir, "state"), log = join(dir, "calls");
	const old = process.env;
	process.env = { ...old, TERM_PROGRAM: "Orca", ORCA_TERMINAL_HANDLE: main.handle, ORCA_WORKTREE_ID: main.worktreeId, PATH: dir };
	t.after(() => { process.env = old; });
	writeFileSync(join(dir, "orca"), `#!${process.execPath}
const fs = require('node:fs'), file = ${JSON.stringify(state)}, s = JSON.parse(fs.readFileSync(file));
const args = process.argv.slice(2), op = args[1], arg = key => args[args.indexOf(key)+1];
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+'\\n');
if (args[0] !== 'terminal' || arg('--environment') !== 'local' || !args.includes('--json')) process.exit(2);
let result;
if (op === 'list') {
  const rows = s.nextRows ?? s.rows;
  delete s.nextRows;
  result = { terminals:rows, totalCount:rows.length, truncated:false, hostScope:{hostIds:['local'],omittedHostIds:[]}, ...s.list };
}
if (op === 'split' || op === 'create') {
  const target = s.children?.shift() ?? s.child;
  s.rows.push(target);
  if (s.unready) s.nextRows = [...s.rows.slice(0,-1), { ...target, ...s.unready }];
  result = op === 'split' ? { split:{handle:target.handle,tabId:target.tabId,leafId:target.leafId} } : { terminal:target };
}
if (op === 'send') result = { send:{ handle:arg('--terminal'), accepted:true, bytesWritten:Buffer.byteLength(arg('--text'))+1 } };
if (op === 'close') {
  if (s.delayClose) s.nextRows = s.rows;
  if (!s.keep) s.rows = s.rows.filter(r => r.handle !== arg('--terminal'));
  result = { close:{handle:arg('--terminal'),ptyKilled:true} };
}
fs.writeFileSync(file, JSON.stringify(s));
if (s.fail === op) { console.error('private diagnostic'); process.exit(1); }
console.log(JSON.stringify({ok:true, result:s.override?.[op] ?? result}));
`, { mode: 0o700 });
	const set = (changes: object) => writeFileSync(state, JSON.stringify({ rows: [main, other], child, ...changes }));
	set({});
	const calls = (op: string): string[][] => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]).filter(a => a[1] === op) : [];
	const start = () => {
		const host = owner();
		assert.equal(host.name, "orca"); // No call below this point can run Herdr.
		const provider = launch();
		assert.equal(provider.name, "orca");
		return { host, provider, create: () => provider.createSurface({ name: "one", cwd: dir }) };
	};
	return { dir, set, calls, start };
}

test("only an explicit Orca pane selects Orca; never take over Herdr or use its marker socket", t => {
	const w = world(t), env = process.env;
	for (const change of [{ TERM_PROGRAM: "other" }, { ORCA_TERMINAL_HANDLE: "" }, { ORCA_WORKTREE_ID: "" }, { ORCA_TERMINAL_HANDLE: "--all" }, { HERDR_ENV: "1" }, { HERDR_PANE_ID: "p" }]) {
		process.env = { ...env, ...change };
		assert.equal(owner().name, "herdr");
		assert.equal(launch().name, "herdr");
	}
	assert.equal(w.calls("list").length, 0);
	process.env = env;
	const { host } = w.start();
	assert.equal(binding.markers?.(), undefined);
	assert.equal(host.isAvailable(), true);
	assert.equal(process.env.HERDR_PANE_ID, undefined);
});

test("the launching pane must still be the same live local terminal, not just the same handle", async t => {
	const w = world(t), { host, create } = w.start();
	assert.ok(host.isAvailable());
	for (const row of [{ ...main, executionHostId: "ssh" }, { ...main, worktreeId: "another" }, { ...main, incarnationId: "changed" }, { ...main, writable: false }, other]) {
		w.set({ rows: [row] });
		assert.equal(host.isAvailable(), false);
		await assert.rejects(async () => create());
	}
	assert.deepEqual(w.calls("split"), []);
});

test("Maestro fresh launch: dispatch a private script once, keep the parent link, consume only this session's result and close its split", async t => {
	const w = world(t), { host, provider } = w.start();
	const cwd = join(w.dir, "project's folder"), sessionDir = join(w.dir, "parent's sessions"), sessionFile = join(sessionDir, "main.jsonl");
	mkdirSync(cwd);
	const link = { item: "t_abcdefghij", session: sessionFile };
	noteParent("one", link);
	const gate: ReviewStart = { current: async () => { checks++; } };
	let checks = 0;
	const run = await reviewed(gate, () => launchPiSubagent({
		kind: "fresh", name: "one", cwd, task: parentHeader(1, "private task", undefined, link),
		parent: { ...parent, sessionDir, sessionFile },
		behavior: { deniedTools: ["subagent"], autoExit: true, interactive: false, sessionMode: "standalone" },
		runtimePlan: { model: "test/local", modelId: "local", provider: "test", modelSource: "parent", thinking: "low", thinkingSource: "parent" },
	}, launchOperationsFromSurface(provider, paneConfig)));
	assert.equal(checks, 2);
	assert.ok(gate.dispatched && run.ownsSurface);
	assert.notEqual(run.surface, child.handle);
	assert.equal(run.processIdentityFile, undefined);
	const script = readFileSync(run.launchScriptFile, "utf8");
	assert.equal(statSync(run.launchScriptFile).mode & 0o077, 0);
	assert.ok(script.includes(`cd ${shellQuote(cwd)} && `));
	assert.ok(script.includes(`PI_SUBAGENT_PARENT_SESSION=${shellQuote(sessionFile)}`));
	assert.ok(script.includes(`PI_SUBAGENT_SESSION=${shellQuote(run.sessionFile)}`));
	assert.ok(script.includes(`PI_SUBAGENT_SURFACE=${shellQuote(run.surface)}`));
	assert.ok(script.includes("PI_DENY_TOOLS='subagent'"));
	assert.match(w.calls("split").flat().join(" "), /--terminal term_main --direction horizontal/);
	assert.equal(w.calls("send").length, 1);
	const sent = w.calls("send")[0]!;
	assert.ok(sent.includes("--enter") && sent.includes(child.handle));
	assert.ok(sent[sent.indexOf("--text") + 1]!.endsWith(`bash ${shellQuote(run.launchScriptFile)}`));
	assert.doesNotMatch(sent.join(" "), /PI_SUBAGENT|private task|test\/local/);
	assert.deepEqual((await host.listSurfaces()).map(p => p.id), [run.surface]);
	assert.equal((await host.inspectSurface(run.surface)).kind, "present");
	writeFileSync(`${run.sessionFile}.exit`, JSON.stringify({ type: "done" }));
	const completion = await waitForCompletion(new AbortController().signal, { intervalMs: 1, sessionFile: run.sessionFile, readTerminalTail: async () => host.readScreen(run.surface) });
	assert.deepEqual(completion, { reason: "done", exitCode: 0 });
	await host.closeSurface(run.surface);
	await host.waitForSurfaceAbsence(run.surface);
	assert.equal((await host.inspectSurface(run.surface)).kind, "missing");
	assert.equal(w.calls("close").length, 1);
	const close = w.calls("close")[0]!;
	assert.equal(close[close.indexOf("--terminal") + 1], child.handle);
	assert.ok(!close.includes("--tab") && !close.includes("--all"));
});

test("foreign panes, incomplete observations, lost transport and reused identities never authorize input or closure", async t => {
	const w = world(t), { host, provider, create } = w.start(), id = await create();
	for (const invalid of [child.handle, main.handle, other.handle]) await assert.rejects(async () => host.closeSurface(invalid));
	for (const observation of [{ fail: "list" }, { list: { truncated: true } }, { list: { hostScope: { hostIds: [], omittedHostIds: ["local"] } } },
		{ list: { totalCount: 3 } }, { rows: [main, {}] }, { rows: [main, child, child] },
		...[{ incarnationId: "different" }, { ptyId: null }, { tabId: "other" }, { executionHostId: "ssh" }].map(change => ({ rows: [main, { ...child, ...change }] }))]) {
		w.set(observation);
		assert.equal((await host.inspectSurface(id)).kind, "unavailable");
		await assert.rejects(async () => host.listSurfaces());
		await assert.rejects(async () => host.closeSurface(id));
		await assert.rejects(async () => host.waitForSurfaceAbsence(id));
	}
	await assert.rejects(async () => provider.runScript(id, "pi", { scriptPath: join(w.dir, "test"), scriptPreamble: "" }));
	assert.deepEqual(w.calls("send"), []);
	assert.deepEqual(w.calls("close"), []);
});

test("an unrelated terminal without host metadata does not block local launch or cancellation", async t => {
	const w = world(t), { host, create, provider } = w.start();
	w.set({ rows: [main, { ...other, executionHostId: undefined }] });
	assert.ok(host.isAvailable());
	const id = await create();
	await provider.runScript(id, "pi", { scriptPath: join(w.dir, "launch"), scriptPreamble: "# Subagent launch script for one" });
	await host.closeSurface(id);
	assert.equal((await host.inspectSurface(id)).kind, "missing");
	for (const op of ["send", "close"]) assert.deepEqual(w.calls(op).map(a => a[a.indexOf("--terminal") + 1]), [child.handle]);
});

test("unknown hosts cannot launch or receive input, and still count as evidence of identity and presence", async t => {
	const w = world(t), { host, create, provider } = w.start();
	w.set({ rows: [{ ...main, executionHostId: undefined }] });
	assert.equal(host.isAvailable(), false);
	await assert.rejects(async () => create());
	assert.deepEqual(w.calls("split"), []);
	assert.deepEqual(w.calls("create"), []);
	w.set({});
	const id = await create(), unknown = { ...other, executionHostId: undefined };
	const alias = { ...unknown, ptyId: child.ptyId };
	for (const rows of [[main, { ...child, executionHostId: undefined }], [main, child, { ...unknown, handle: child.handle }],
		[main, child, alias], [main, child, { ...unknown, tabId: child.tabId, leafId: child.leafId }], [main, alias]]) {
		w.set({ rows });
		assert.equal((await host.inspectSurface(id)).kind, "unavailable");
		await assert.rejects(async () => provider.runScript(id, "pi", { scriptPath: join(w.dir, "launch"), scriptPreamble: "# Subagent launch script for one" }));
		await assert.rejects(async () => host.closeSurface(id));
		await assert.rejects(host.waitForSurfaceAbsence(id));
	}
	assert.deepEqual(w.calls("send"), []);
	assert.deepEqual(w.calls("close"), []);
});

test("a split with no verifiable new terminal is uncertain, never retried or closed", async t => {
	const w = world(t), { create } = w.start();
	for (const change of [{ fail: "split" }, { child: other }, { child: main }, { child: { ...child, tabId: "other" } }, { override: { split: {} } }]) {
		w.set(change);
		await assert.rejects(async () => create(), e => isAcquisitionUncertainError(e) && e.uncertainty.kind === "surface-create" && !e.message.includes("private diagnostic"));
	}
	assert.equal(w.calls("split").length, 5);
	assert.deepEqual(w.calls("close"), []);
});

test("cancel needs independent evidence of absence; a later replacement is not a target", async t => {
	const w = world(t), { create, host } = w.start(), id = await create();
	w.set({ rows: [main, child, other], keep: true });
	await assert.rejects(async () => host.closeSurface(id));
	await assert.rejects(async () => host.waitForSurfaceAbsence(id, { timeoutMs: 1 }));
	w.set({});
	await host.waitForSurfaceAbsence(id);
	w.set({ rows: [main, child, other] });
	await host.closeSurface(id);
	assert.equal(w.calls("close").length, 1);
});

test("concurrent launches split the parent once, respect maxPerTab and split only an owned new tab", async t => {
	const w = world(t), { create } = w.start();
	const second = { ...row("second"), tabId: "new-tab" }, third = { ...row("third"), tabId: "new-tab" };
	w.set({ children: [child, second, third] });
	const ids = await Promise.all([create(), create(), create()]);
	assert.equal(new Set(ids).size, 3);
	assert.deepEqual(w.calls("split").map(a => a[a.indexOf("--terminal") + 1]), [main.handle, second.handle]);
	assert.equal(w.calls("create").length, 1);
	const open = w.calls("create")[0]!;
	assert.equal(open[open.indexOf("--worktree") + 1], `id:${main.worktreeId}`);
	assert.ok(!open.includes("--focus"));
});

test("pending split, shell and close recheck the graph, not the mutation", async t => {
	const w = world(t), { create, provider, host } = w.start();
	w.set({ unready: { orphaned: true, tabId: "pty:pending" } });
	const id = await create();
	w.set({ rows: [main, other, child], nextRows: [main, other, { ...child, connected: false, writable: false }], delayClose: true });
	await provider.waitForShellReady(id);
	await host.closeSurface(id);
	assert.equal((await host.inspectSurface(id)).kind, "missing");
	assert.equal(w.calls("split").length, 1);
	assert.equal(w.calls("close").length, 1);
});
