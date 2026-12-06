import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createProcs, type Tracked } from "../src/jobs/proc.ts";
import { until } from "./link/fakes.ts";

// One process lifecycle for both runners (jobs/proc.ts), on real processes: the record is marked before the spawn and gets the pid and then the start time; a look tells the process by pid and start
// time, or by its owner marker when the record lost its pid; a stop reaps the group (SIGTERM, then SIGKILL after the grace) and signals nothing when the pid is another process's now.

let root = "";
const started: number[] = [];
beforeEach(() => void (root = mkdtempSync(join(process.env.SB_TEST_ROOT ?? tmpdir(), "psb-jobproc-")))); // inside the run's root: the kill guard lets its children be signalled
afterEach(() => {
	for (const pid of started.splice(0)) try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
	rmSync(root, { recursive: true, force: true });
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function stubborn(owner: string, pipes = false) {
	const script = join(root, "stubborn.mjs");
	writeFileSync(script, `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);\n`);
	const procs = createProcs(), marks: string[] = [], rec: Tracked = { owner };
	const child = procs.start({ file: process.execPath, args: [script], cwd: root, env: { PATH: process.env.PATH }, pipes, owner }, {
		mark: () => void marks.push(`mark pid=${String(rec.pid)}`), pid: (pid) => void (rec.pid = pid), started: (t) => void (rec.started = t),
	});
	started.push(child.pid!);
	return { procs, child, rec, marks };
}

test("start marks the record before the spawn, then gives the pid and its start time; a look tells it by both, and a different start time reads as gone (review RV-F001)", async () => {
	const { procs, rec, marks } = stubborn("job-aaaaaaaa");
	assert.deepEqual(marks, ["mark pid=undefined"]);
	await until(() => rec.started !== undefined, 5000, "the start time");
	assert.deepEqual(await procs.look([rec]), [{ state: "live", ref: { pid: rec.pid, started: rec.started } }]);
	assert.deepEqual(await procs.look([{ ...rec, started: "Thu Jan  1 00:00:00 1970" }]), [{ state: "gone" }], "the pid now holds another process");
	await procs.stop({ pid: rec.pid!, started: "Thu Jan  1 00:00:00 1970" }, 100);
	assert.ok(alive(rec.pid!), "nothing is signalled when the start time differs");
});

test("a record that lost its pid finds its process by the owner marker; one no process carries is gone (review RV-F006)", async () => {
	const { procs, rec } = stubborn("job-bbbbbbbb");
	await until(() => rec.started !== undefined, 5000, "the start time");
	assert.deepEqual(await procs.look([{ owner: "job-bbbbbbbb" }, { owner: "job-cccccccc" }]), [{ state: "live", ref: { pid: rec.pid, started: rec.started } }, { state: "gone" }]);
	assert.deepEqual(await procs.look([{ pid: rec.pid, owner: "job-bbbbbbbb" }]), [{ state: "live", ref: { pid: rec.pid, started: rec.started } }], "a pid whose start time was never read is checked by its marker");
});

test("stop reaps the group: a process that ignores SIGTERM gets SIGKILL after the grace; stopChild does the same by the handle (review RV-F005)", async () => {
	const one = stubborn("job-dddddddd");
	await until(() => one.rec.started !== undefined, 5000, "the start time");
	await one.procs.stop({ pid: one.rec.pid!, started: one.rec.started! }, 200);
	await until(() => !alive(one.rec.pid!), 5000, "the SIGKILL after the grace");
	const two = stubborn("evidence-eeeeeeee", true);
	const exited = new Promise<string | null>((done) => two.child.once("exit", (_code, signal) => done(signal)));
	two.procs.stopChild(two.child, 200);
	assert.equal(await exited, "SIGKILL");
});
