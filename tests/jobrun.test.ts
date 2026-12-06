import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, test } from "node:test";
import { readRun, type RunRecord, runWork, writeRun } from "../src/jobs/ledger.ts";
import type { JobWire } from "../src/link/jobwire.ts";
import { findItem } from "../src/pool/store.ts";
import { createJobRunner, jobEnv, KILL_AFTER_MS, QUEUE_MS, summaryOf } from "../src/server/jobrun.ts";

// A box's runner (docs/specs/2026-12-06-straw-link-later.md §1): admission against the device's budget leaves a job queued, the queue goes by tier then time, the fetch and worktree come before the
// detached `job exec`, which a pool script claim counts; an exit.json ends it (pass or fail, the worktree removed either way), the time limit gets SIGTERM then SIGKILL, a restarted runner adopts a
// live pid and ends one that died without an exit code. Git, the start, the signals and the clock are the test's.

const SHA = "a1b2c3d4e5f6".padEnd(40, "0"), FROM = "gr2q7gf5lh6pzfdnurnkvputhe";
let root = "", stateDir = "", project = "";
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "psb-jobrun-"));
	stateDir = join(root, "state");
	project = join(root, "rest-api-v3");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(project, { recursive: true });
	config(4, { points: 2 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function config(budget: number | undefined, job: Record<string, unknown> = {}) {
	writeFileSync(join(stateDir, "config.json"), JSON.stringify({ ...(budget !== undefined ? { capacity: { budget } } : {}), jobs: { "v3-unit": { repo: "rest-api-v3", argv: ["scripts/agent/gate.sh", "unit"], class: "test", timeoutMin: 1, summary: "^(Passed|Failed)!.*", ...job } } }));
}
function rig(o: { fetchFails?: boolean } = {}) {
	let t = Date.now(), pid = 4000;
	const sent: JobWire[] = [], git: string[][] = [], starts: string[][] = [], kills: [number, string][] = [], alive = new Set<number>(), envs: NodeJS.ProcessEnv[] = [];
	const runner = createJobRunner({
		stateDir, now: () => t, log: (e, f) => void (process.env.DBG && console.log(e, f)), send: (_rec, m) => void sent.push(m), project: () => project, allowed: () => undefined, cli: "cli.mjs", env: { PATH: "/bin", PI_SUBAGENT_ID: "x", HERDR_PANE_ID: "p", KEEP: "1" },
		git: async (args) => { git.push(args); if (o.fetchFails && args[0] === "fetch") throw new Error("git fetch failed: couldn't find remote ref"); return args[0] === "rev-parse" ? SHA : ""; },
		start: (args, env) => { starts.push(args); envs.push(env); alive.add(++pid); return pid; }, kill: (p, s) => void kills.push([p, s]), alive: (p) => alive.has(p), worktreeOf: (_repo, id) => join(root, "wt", id.slice(0, 8)),
	});
	return { runner, sent, git, starts, kills, alive, envs, advance: (ms: number) => void (t += ms) };
}
let n = 0;
function queue(r: ReturnType<typeof rig>, tier: RunRecord["request"]["tier"] = "normal"): RunRecord {
	const id = (++n).toString(16).padStart(32, "0"), rec: RunRecord = { v: 1, id, kind: "job", team: "t", from: FROM, fromLabel: "alice-mac", request: { kind: "job", name: "v3-unit", ref: "feat/x", why: "gate", tier, by: "work-on" }, sentAt: Date.now(), at: Date.now() + n, state: "queued" };
	writeRun(stateDir, rec);
	assert.equal(r.runner.admit(rec).op, "queued");
	return rec;
}
const ended = (id: string, code: number | null, out: string) => {
	mkdirSync(runWork(stateDir, id), { recursive: true });
	writeFileSync(join(runWork(stateDir, id), "out.log"), out);
	writeFileSync(join(runWork(stateDir, id), "exit.json"), JSON.stringify({ code, signal: null, at: Date.now() + 372_000 }));
};

test("a job runs: fetch, worktree, detached job exec without pi's variables, a pool claim; its exit ends it with the summary line and the log, the worktree removed and the claim done", async () => {
	const r = rig(), rec = queue(r);
	await r.runner.tick();
	assert.deepEqual(r.git.map((a) => a.slice(0, 2)), [["fetch", "--no-tags"], ["rev-parse", "FETCH_HEAD"], ["worktree", "add"]]);
	assert.deepEqual(r.starts, [["cli.mjs", "job", "exec", "--id", rec.id]]);
	assert.deepEqual([r.envs[0]!.PI_SUBAGENT_ID, r.envs[0]!.HERDR_PANE_ID, r.envs[0]!.KEEP, r.envs[0]!.SB_TIER, r.envs[0]!.STRAW_BOSS_OWNER], [undefined, undefined, "1", "normal", `job-${rec.id.slice(0, 8)}`]);
	const running = readRun(stateDir, rec.id)!;
	assert.deepEqual([running.state, running.sha, running.pid, running.job?.argv], ["running", SHA, 4001, ["scripts/agent/gate.sh", "unit"]]);
	assert.equal(findItem(stateDir, running.claim!.item)?.item.claim?.by, `script:job-${rec.id.slice(0, 8)}`, "the device row counts it as a script claim");
	await r.runner.tick();
	assert.equal(r.sent.length, 0, "running, nothing to say");
	ended(rec.id, 0, "build\nPassed! 812 passed\ncleanup\n");
	await r.runner.tick();
	const m = r.sent[0] as Extract<JobWire, { op: "result" }>;
	assert.deepEqual([m.outcome, m.exit, m.sha, m.line], ["pass", 0, SHA, "Passed! 812 passed"]);
	assert.ok(m.ms >= 372_000 && m.ms < 400_000, `${m.ms} ms: from the start to the exit`);
	assert.equal(gunzipSync(m.file!.gz).toString(), "build\nPassed! 812 passed\ncleanup\n");
	assert.deepEqual(r.git.at(-1)!.slice(0, 3), ["worktree", "remove", "--force"]);
	assert.equal(readRun(stateDir, rec.id)!.state, "done");
	assert.equal(findItem(stateDir, running.claim!.item)?.item.state, "done");
});

test("a failing job says fail with its exit code and still removes its worktree; a fetch that fails refuses the job with the ref named", async () => {
	const r = rig(), rec = queue(r);
	await r.runner.tick();
	ended(rec.id, 1, "Failed! 3 failed, 812 passed\n");
	await r.runner.tick();
	assert.deepEqual([(r.sent[0] as { outcome: string }).outcome, (r.sent[0] as { exit: number }).exit, (r.sent[0] as { line: string }).line], ["fail", 1, "Failed! 3 failed, 812 passed"]);
	assert.equal(r.git.at(-1)![1], "remove");
	await new Promise((done) => setImmediate(done));
	await r.runner.tick(); // the first runner's last look, before a second runner shares the folder
	const f = rig({ fetchFails: true }), bad = queue(f);
	await f.runner.tick();
	assert.deepEqual(f.sent, [{ op: "refused", id: bad.id, why: "ref feat/x not found on origin of rest-api-v3" }]);
	assert.equal(f.starts.length, 0);
});

test("admission: no room leaves the job queued, the queue goes by tier then time, and a job queued past 120 minutes is refused with the admission's words", async () => {
	config(1, { points: 2 });
	const r = rig(), low = queue(r, "low");
	await r.runner.tick();
	assert.equal(readRun(stateDir, low.id)!.state, "queued");
	assert.equal(r.starts.length, 0);
	config(2, { points: 2 });
	const high = queue(r, "high");
	await r.runner.tick();
	assert.deepEqual(r.starts.map((a) => a[4]), [high.id], "the high job first, though it came later; the low one waits behind it for room");
	assert.equal(readRun(stateDir, low.id)!.state, "queued");
	r.advance(QUEUE_MS + 60_000);
	await r.runner.tick();
	const refused = r.sent.find((m) => m.op === "refused") as { why: string } | undefined;
	assert.match(refused!.why, /^not started in 120 minutes: the device runs .* capacity points/);
});

test("the time limit: SIGTERM to the group, SIGKILL 10 s later, a timeout result once it is gone; a cancel of a queued job refuses it", async () => {
	const r = rig(), rec = queue(r);
	await r.runner.tick();
	r.advance(61_000);
	await r.runner.tick();
	assert.deepEqual(r.kills, [[4001, "SIGTERM"]]);
	r.advance(KILL_AFTER_MS);
	await r.runner.tick();
	assert.deepEqual(r.kills.at(-1), [4001, "SIGKILL"]);
	r.alive.delete(4001);
	await r.runner.tick();
	assert.deepEqual([(r.sent[0] as { outcome: string }).outcome, r.sent[0]!.op], ["timeout", "result"]);
	config(0.5);
	const waiting = queue(r);
	r.runner.stop(readRun(stateDir, waiting.id)!, "cancelled");
	assert.deepEqual(r.sent.at(-1), { op: "refused", id: waiting.id, why: "cancelled by its sender" });
});

test("a restarted runner adopts a live job, ends one whose pid died without an exit code, and a cancel of a running one reads error: cancelled", async () => {
	const r = rig(), a = queue(r);
	await r.runner.tick();
	const again = rig();
	again.alive.add(4001);
	await again.runner.tick();
	assert.equal(again.sent.length, 0, "alive: waits for its exit.json");
	again.alive.delete(4001);
	await again.runner.tick();
	assert.deepEqual([(again.sent[0] as { outcome: string }).outcome, (again.sent[0] as { line: string }).line], ["error", "the runner ended without an exit code"]);
	const b = queue(r);
	await r.runner.tick();
	r.runner.stop(readRun(stateDir, b.id)!, "cancelled");
	assert.deepEqual(r.kills.at(-1), [readRun(stateDir, b.id)!.pid, "SIGTERM"]);
	ended(b.id, null, "half\n");
	await r.runner.tick();
	const m = r.sent.at(-1) as { outcome: string; line: string };
	assert.deepEqual([m.outcome, m.line], ["error", "cancelled · half"]);
	void a;
});

test("summaryOf takes the last line the regex matches, else the last line; jobEnv keeps SB_TIER", () => {
	assert.equal(summaryOf("Passed! 1\nx\nFailed! 2\ny\n", "^(Passed|Failed)!"), "Failed! 2");
	assert.equal(summaryOf("a\n\nb\n\n"), "b");
	assert.equal(summaryOf("a\n", "(bad"), "a");
	assert.equal(jobEnv({ SB_TIER: "low" }, { request: { tier: "urgent" }, id: "0".repeat(32) } as RunRecord).SB_TIER, "urgent");
});

test("job exec runs the program through heavy run in the worktree, logs its output without heavy run's progress lines, and writes exit.json", async () => {
	const { runJobExec } = await import("../src/jobs/exec.ts");
	const cli = join(root, "fake-cli.mjs"), wt = join(root, "wt");
	mkdirSync(wt, { recursive: true });
	writeFileSync(cli, `const a = process.argv.slice(2); console.log(JSON.stringify({ progress: { message: "waiting" } })); console.log("args " + a.slice(0, 2).join(" ") + " -- " + a.slice(a.indexOf("--") + 1).join(" ")); console.log("cwd " + process.cwd()); console.error("warn"); process.exit(3);\n`);
	const id = "f".repeat(32);
	writeRun(stateDir, { v: 1, id, kind: "job", team: "t", from: FROM, fromLabel: "a", request: { kind: "job", name: "v3-unit", ref: "main", why: "", tier: "low", by: "" }, sentAt: 0, at: 0, state: "running", worktree: wt, job: { repo: "r", argv: ["gate.sh", "unit"], class: "test", points: 1, timeoutMin: 1, keep: false } });
	mkdirSync(runWork(stateDir, id), { recursive: true });
	const errs: string[] = [];
	assert.equal(await runJobExec(["exec", "--id", id], { stateDir, env: { PATH: process.env.PATH }, err: (t) => void errs.push(t), cli, signals: () => {} }), 0);
	const { readFileSync, realpathSync } = await import("node:fs");
	const log = readFileSync(join(runWork(stateDir, id), "out.log"), "utf8");
	assert.ok(!log.includes("progress"), log);
	assert.match(log, /^args heavy run -- gate\.sh unit$/m);
	assert.ok(log.includes(`cwd ${realpathSync(wt)}`) || log.includes(`cwd ${wt}`), log);
	assert.match(log, /warn/);
	assert.equal(JSON.parse(readFileSync(join(runWork(stateDir, id), "exit.json"), "utf8")).code, 3);
	assert.equal(await runJobExec(["exec", "--id", "0".repeat(32)], { stateDir, env: {}, err: (t) => void errs.push(t) }), 1);
	assert.equal(await runJobExec(["run"], { stateDir, env: {}, err: (t) => void errs.push(t) }), 2);
});
