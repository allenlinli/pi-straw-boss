import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { closeoutPath, mainCloseout, readCloseout } from "../src/closeout.ts";
import { parkedResult, setHostCancel } from "../src/host/park.ts";
import { abortHost, activateHost, claimHost, prepareHost, registerHost } from "../src/host/rotation.ts";
import { HOST_STATE_KEY, setHostState } from "../src/host/state.ts";
import type { Kit } from "../src/state.ts";
import { readRecord, updateRecord } from "../src/stragglerrecord.ts";
import { World } from "./fakes.ts";
import { fakePi } from "./host-fake.ts";

// The main and the host are separate pi extensions. Only their session manager is shared.
async function world(t: TestContext) {
	const w = new World(), dir = w.stateDir, mainPane = "w1:p1", childPane = "w1:p2";
	const slots = globalThis as unknown as Record<symbol, unknown>, runtime = Symbol.for("pi-subagents/runtime");
	const saved = [runtime, HOST_STATE_KEY, Symbol.for("pi-straw-boss/host-rotation/v1"), Symbol.for("pi-straw-boss/host-park")].map(key => [key, slots[key]] as const);
	t.after(async () => { await w.stopAll(); for (const [key, value] of saved) slots[key] = value; });
	const identity = (id: string) => ({ id, file: join(dir, `2026-12-17T00-00-00-000Z_${id}.jsonl`) });
	const from = identity("aaaa0001"), to = identity("bbbb0002"), child = join(dir, "child.jsonl"), art = join(dir, "artifacts", from.id);
	const run = { id: "run1", name: "child", persistent: false, delivery: "pending" }, script = join(art, "subagent-scripts", `child-${run.id}.sh`);
	const row = { ...run, sessionFile: child, launchScriptFile: script, lifecycle: { delivery: "pending" } };
	const commands: string[] = [], attempt = { from, transferId: randomUUID(), runs: [run] };
	const runningSubagents = new Map([[run.id, row]]);
	slots[runtime] = { runningSubagents };
	setHostState({ state: "active", from: "test" });
	setHostCancel(async id => { commands.push(id); return { details: {status: "confirmed"} }; });
	const host = (who: typeof from) => {
		const f = fakePi("host");
		Object.assign(f.ctx.sessionManager, { getSessionId: () => who.id, getSessionFile: () => who.file, getSessionDir: () => dir,
			getEntries: () => [{ type: "message", message: {role: "toolResult", toolName: "subagent", details: row} }] });
		registerHost(f.pi, { send() {}, busy: () => false, resume() {}, moveKept() {} });
		return f;
	};
	const a = host(from), b = host(to);
	await a.emit("session_start");
	const transfer = async () => {
		const offer = prepareHost(attempt), receipt = { ...attempt, to };
		await a.emit("session_shutdown", { reason: "new", targetSessionFile: to.file });
		offer.bind(b.ctx.sessionManager);
		await b.emit("session_start", { reason: "new", previousSessionFile: from.file });
		claimHost(receipt);
		activateHost(receipt);
	};
	const herdr = w.herdr.runFor(mainPane);
	const main = async (owner: typeof a, sessions: () => Promise<never[]> = async () => []) => {
		const f = fakePi("main"), file = owner.ctx.sessionManager.getSessionFile();
		Object.assign(f.ctx, {sessionManager: owner.ctx.sessionManager});
		f.pi.getSessionName = () => "main";
		const kit = { pi: f.pi, guiDir: dir, cfg: {run: herdr, now: Date.now, sleep: async () => {}, cwd: () => dir}, role: () => "main",
			s: {file, at: {workspaceId: "w1"}, info: {}, saved: {}, branch: () => []} } as unknown as Kit;
		const close = mainCloseout(kit, sessions);
		await f.emit("session_start");
		return { close, shutdown: () => f.emit("session_shutdown", {reason: "reload"}) };
	};
	const pane = () => {
		mkdirSync(join(art, "subagent-scripts"), {recursive: true});
		mkdirSync(join(art, "subagent-activity"), {recursive: true});
		writeFileSync(join(art, "subagent-activity", `${run.id}.json`), "{}");
		writeFileSync(script, `# Session: ${child}\n# Surface: ${childPane}\nPI_SUBAGENT_AUTO_EXIT=0 pi\n`);
		writeFileSync(child, '{"type":"message","message":{"role":"user"}}\n');
		Object.assign(w.herdr.addPane(childPane, "w1:t1"), { agent_status: "idle", agent_session: {value: child}, processes: [{name: "bash", argv: ["bash", script]}] });
	};
	const marked = () => parkedResult({customType: "subagent_result", details: {id: run.id, error: "cancelled"}});
	return { w, main, a, b, transfer, commands, pane, attempt, from, to, marked, child, mainPane, childPane, herdr, runningSubagents };
}

test("a close-out whose survey outlives a transfer cannot cancel or mark the new owner's child; the verified successor can", async t => {
	const x = await world(t);
	const old = await x.main(x.a, async () => { await x.transfer(); return []; });
	await old.close();
	assert.deepEqual(x.commands, []);
	assert.equal(x.marked(), undefined);
	assert.deepEqual(readRecord(x.from.file).runs, {});
	assert.equal(readCloseout(closeoutPath(x.w.stateDir, x.from.file))?.step, "closing");
	assert.equal(await (await x.main(x.b)).close(), "closed");
	assert.deepEqual(x.commands, ["run1"]);
	assert.equal(readRecord(x.to.file).runs.run1?.state, "closed-out");
});

test("a prepared transfer hides the host inventory, not a reason to close the original run's pane", async t => {
	const x = await world(t);
	x.pane();
	const old = await x.main(x.a, async () => { prepareHost(x.attempt); return []; });
	await old.close();
	assert.deepEqual(x.w.herdr.closed, []);
	assert.deepEqual(x.commands, []);
	assert.deepEqual(readRecord(x.from.file).runs, {});
	assert.equal(readCloseout(closeoutPath(x.w.stateDir, x.from.file))?.step, "closing");
});

test("main shutdown revokes a pending close-out even before the host extension shuts down", async t => {
	const x = await world(t), old = await x.main(x.a, async () => { await old.shutdown(); return []; });
	await old.close();
	assert.deepEqual(x.commands, []);
	assert.equal(x.marked(), undefined);
});

test("a rescue loses control during pane proof: no close, adoption or late rescue; an abort restores the original main", async t => {
	const x = await world(t);
	let pending = false;
	const a = x.w.agent({ id: x.from.id, pane: x.mainPane, tab: "w1:t1", deps: {run: async args => {
		if (!pending && args[1] === "process-info" && args.includes(x.childPane)) { prepareHost(x.attempt); pending = true; }
		return x.herdr(args);
	}} });
	a.file = x.from.file;
	await a.start();
	x.pane();
	updateRecord(x.from.file, r => void (r.runs.run1 = {file: x.child, name: "child", state: "offered", at: "t", pane: x.childPane}));
	const event = {toolName: "subagent_resume", toolCallId: "resume", input: {sessionPath: x.child}};
	const block = await a.fireResult("tool_call", event) as {block?: boolean} | undefined;
	assert.equal(pending, true);
	assert.deepEqual(x.w.herdr.closed, []);
	assert.equal(block?.block, true);
	await a.fire("tool_result", {...event, details: {id: "late"}, isError: false});
	assert.equal(readRecord(x.from.file).runs.run1?.state, "offered");
	assert.deepEqual(readRecord(x.from.file).rescues, {});
	abortHost(x.attempt);
	x.runningSubagents.clear(); // The host no longer tracks the run; the offer can now be used.
	assert.equal(await a.fireResult("tool_call", event), undefined);
	assert.deepEqual(x.w.herdr.closed, [x.childPane]);
	await a.fire("tool_result", {...event, details: {id: "started"}, isError: false});
	assert.equal(readRecord(x.from.file).runs.run1?.rescuedBy, "started");
});
