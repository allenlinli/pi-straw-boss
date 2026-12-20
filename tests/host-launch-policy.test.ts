import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { HerdrSurfaceProvider } from "../src/host/herdr/herdr-surface-provider.ts";
import { hostSurfaceBinding } from "../src/host/host-surface.ts";
import { jobExports, noteAdmitted } from "../src/host/jobenv.ts";
import { noteParent, parentHeader } from "../src/host/parentlink.ts";
import { reviewed, type ReviewStart } from "../src/review/start.ts";

const paneConfig = { mode: "grouped", maxPerTab: 2, direction: "right" } as const;
const cwd = process.env.HOME!, worker = "PI_SUBAGENT_AGENT='worker' pi";
const providers = {
	owner: () => hostSurfaceBinding.createProvider({ backend: "legacy" }, paneConfig, () => "/bin/bash"),
	launch: () => hostSurfaceBinding.createLaunchProvider({
		paneConfig, parent: { cwd, sessionFile: "p", sessionId: "parent", sessionDir: cwd },
		modelRegistry: { find: () => undefined, available: () => [], hasConfiguredAuth: () => false, supportedThinkingLevels: () => [], clampThinkingLevel: (_, level) => level },
	}),
};

for (const [name, create] of Object.entries(providers)) {
	test(`${name}: await review before placement and script setup; only dispatch spends the claim`, async () => {
		const provider = create(), stop = new Error("at adapter"), refused = new Error("review refused");
		assert.ok(provider instanceof HerdrSurfaceProvider);
		const events: string[] = [];
		const gate: ReviewStart = { current: async () => { events.push("review"); await Promise.resolve(); }, requireControl: () => events.push("control") };
		const surface = () => provider.createSurface({ name, cwd, get placement(): never { events.push("placement"); throw stop; } });
		const message = join(cwd, `${name}.md`), link = { item: "t_abcdefghij", session: join(cwd, "parent.jsonl") };
		writeFileSync(message, parentHeader(1, name, undefined, link));
		noteParent(name, link);
		const command = `PI_SUBAGENT_NAME='${name}' pi '@${message}'`;
		const script = () => provider.runScript("pane", command, {
			get scriptPath(): never { events.push("script"); throw stop; }, scriptPreamble: "",
		});
		await reviewed(gate, async () => {
			await assert.rejects(surface(), e => e === stop);
			assert.deepEqual(events, ["review", "control", "placement"]);
			assert.equal(gate.dispatched, undefined);
			const validate = gate.current;
			gate.current = async () => { throw refused; };
			await assert.rejects(surface(), e => e === refused);
			await assert.rejects(script(), e => e === refused);
			assert.equal(gate.dispatched, undefined);
			gate.current = validate;
			await assert.rejects(script(), e => e === stop);
			assert.equal(gate.dispatched, true);
			await assert.rejects(script(), /already dispatched/);
			await assert.rejects(surface(), /already dispatched/);
		});
		assert.deepEqual(events, ["review", "control", "placement", "review", "control", "script"]);
		assert.ok(provider.launchLines(command)?.endsWith(`export PI_SUBAGENT_PARENT_ITEM='${link.item}' PI_SUBAGENT_PARENT_SESSION='${link.session}'`));
		assert.doesNotMatch(provider.launchLines(command) ?? "", /PI_SUBAGENT_PARENT/);
	});

	test(`${name}: worktree creation and attached commands are not script dispatches`, async t => {
		const provider = create(), stop = new Error("before worktree I/O");
		const send = t.mock.method(provider, "runCommand", async () => {});
		await reviewed({ current: async () => assert.fail("unexpected review") }, async () => {
			await assert.rejects(async () => provider.createWorktreeSurface({ get name(): never { throw stop; }, cwd, branch: "b", base: "main" }), e => e === stop);
			await provider.attachSurface("existing").runCommand(worker);
		});
		assert.deepEqual(send.mock.calls.map(c => c.arguments), [["existing", worker]]);
	});
}

test("the written script preserves launch order, rereads settings and consumes only the parent link", async () => {
	assert.equal(process.env.HERDR_ENV, undefined); // runInPane must stop after the file write, before any CLI call.
	const provider = new HerdrSurfaceProvider({ paneConfig, platform: "darwin" });
	const dir = join(process.env.PI_CODING_AGENT_DIR!, "straw-boss"), scriptPath = join(cwd, "launch.sh"), message = join(cwd, "first message.md");
	mkdirSync(dir, { recursive: true });
	const config = (workerNice: number, jobThreads: number) => writeFileSync(join(dir, "config.json"), JSON.stringify({ capacity: { workerNice, jobThreads } }));
	const link = { item: "t_abcdefghij", session: join(cwd, "parent.jsonl") };
	noteAdmitted("ordered", "high", link.item);
	noteParent("ordered", link);
	writeFileSync(message, parentHeader(1, "work", undefined, link));
	const command = `PI_SUBAGENT_NAME='ordered' ${worker} '@${message}'`;
	const admitted = `export SB_TIER=high\nexport SB_TODO='${link.item}'`;
	const parent = `export PI_SUBAGENT_PARENT_ITEM='${link.item}' PI_SUBAGENT_PARENT_SESSION='${link.session}'`;
	config(8, 3);
	const gate: ReviewStart = { current: async () => {} };
	await reviewed(gate, async () => {
		const run = () => provider.runScript("pane", command, { scriptPath, scriptPreamble: "set -e\n" });
		await assert.rejects(run(), /herdr is not available/);
		await assert.rejects(run(), /already dispatched/);
	});
	assert.equal(readFileSync(scriptPath, "utf8"), `#!/bin/bash\nset -e\nrenice -n 8 -p $$ >/dev/null 2>&1 || true\n${jobExports(3)}\n${admitted}\n${parent}\n${command}\n`);
	config(0, 0);
	assert.equal(provider.launchLines(command), admitted);
});

test("markerless commands skip settings; only a niceness error is ignored", () => {
	const reads: string[] = [], failure = new Error("threads");
	const provider = new HerdrSurfaceProvider({ paneConfig, platform: "win32",
		workerNice: () => { reads.push("nice"); throw new Error("nice"); }, jobThreads: () => { reads.push("threads"); throw failure; },
	});
	assert.equal(provider.launchLines("pi"), undefined);
	assert.deepEqual(reads, []);
	assert.throws(() => provider.launchLines("PI_SUBAGENT_NAME='Resume' pi"), e => e === failure);
	assert.deepEqual(reads, ["nice", "threads"]);
});

test("Herdr does not own review, worker priority, job caps, admission or parent-link policy", () => {
	const dir = new URL("../src/host/herdr/", import.meta.url);
	const dependencies = /["'](?:[^"']*\/)?(?:review\/start|jobenv|parentlink|workernice)\.ts["']|\b(?:checkReview|readWorkerNice|readJobThreads|admittedExports|parentExports|PI_SUBAGENT_NAME|PI_SUBAGENT_AGENT|SB_TIER|SB_TODO)\b/g;
	const found = readdirSync(dir).filter(f => f.endsWith(".ts")).flatMap(f =>
		(readFileSync(new URL(f, dir), "utf8").match(dependencies) ?? []).map(d => `${f}: ${d}`));
	assert.deepEqual(found, []);
});
