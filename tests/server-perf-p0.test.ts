import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createProcs, type ProcsDeps } from "../src/server/procs.ts";
import type { KillReport } from "../src/procs/kill.ts";
import type { Proc } from "../src/procs/table.ts";
import { fakeClock } from "./fake-clock.ts";

// Phase P0 of docs/specs/2026-12-03-priority-load.md: the sb server's own cost. Each case counts the work a fake world was asked for (ps reads, environment reads, file writes, Herdr requests),
// so a fix that is reverted turns its case red.

const NOW = Date.parse("2026-12-03T04:00:00Z");
/** `ps -o lstart` text (UTC) for a time `agoMs` before NOW. */
const lstart = (agoMs: number) => {
	const d = new Date(NOW - agoMs), day = d.toUTCString().slice(0, 3), mon = d.toUTCString().slice(8, 11), pad = (n: number) => String(n).padStart(2, "0");
	return `${day} ${mon} ${String(d.getUTCDate()).padStart(2, " ")} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
};
const P = (pid: number, ppid: number, over: Partial<Proc> = {}): Proc => ({ pid, ppid, pgid: pid, uid: 501, started: lstart(3_600_000), cpu: 0, comm: "/usr/bin/node", zombie: false, ...over });
const dirs: string[] = [];
let dir: string;
beforeEach(() => void dirs.push((dir = mkdtempSync(join(tmpdir(), "psb-perf-")))));
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function procsWorld(over: Partial<ProcsDeps> = {}) {
	const clock = fakeClock(NOW);
	const w = { table: [P(100, 1), P(101, 100), ...Array.from({ length: 48 }, (_, i) => P(1000 + i, 1))] as Proc[], asked: [] as number[][], reads: 0, log: [] as { event: string; facts: Record<string, unknown> }[], clock };
	const procs = createProcs({
		dir, now: clock.now, log: (event, facts) => w.log.push({ event, facts }), self: [9000], platform: "darwin",
		read: async () => (w.reads++, w.table.map((p) => ({ ...p }))), startOf: (pid) => w.table.find((p) => p.pid === pid)?.started,
		cwds: async () => new Map(), markers: async (pids) => (w.asked.push([...pids]), new Map()), inode: () => "1",
		checkout: () => ({ kind: "none" }), real: (p) => p, exists: () => true, panes: async () => [], workspaces: async () => [],
		reap: async (refs): Promise<KillReport> => ({ termed: refs.length, killed: 0, skipped: 0, groups: 0, left: [] }),
		...over,
	});
	return { w, procs };
}

test("S1: a reap reads the environment of the processes it has not seen, a pid whose program changed again, and a young one again", async () => {
	const { w, procs } = procsWorld();
	await procs.hello({ pid: 100, id: "w1" });
	await procs.reapOwner("w1").catch(() => undefined); // alive: refused before any read
	w.table = w.table.filter((p) => p.pid !== 100);
	await procs.reapOwner("w1");
	assert.equal(w.asked.length, 1);
	assert.equal(w.asked[0]!.length, 49, "the first reap reads every live process once");
	// a second owner ends: nothing new, so no environment is read at all
	w.table.push(P(200, 1));
	await procs.hello({ pid: 200, id: "w2" });
	w.table = w.table.filter((p) => p.pid !== 200);
	const before = w.asked.length;
	await procs.reapOwner("w2");
	assert.deepEqual(w.asked.slice(before), [], "no read: every process was seen");
	// two new processes, one exec (same pid and start time, another program), and one that started a second ago
	w.table.push(P(300, 1), P(301, 300), P(302, 1, { started: lstart(500) }));
	w.table = w.table.map((p) => (p.pid === 1005 ? { ...p, comm: "/bin/zsh" } : p));
	w.table.push(P(400, 1));
	await procs.hello({ pid: 400, id: "w3" });
	w.table = w.table.filter((p) => p.pid !== 400);
	await procs.reapOwner("w3");
	assert.deepEqual(w.asked.at(-1)!.sort((a, b) => a - b), [300, 301, 302, 1005]);
	// the young one's "no marker" was not kept; the others were
	w.table.push(P(500, 1));
	await procs.hello({ pid: 500, id: "w4" });
	w.table = w.table.filter((p) => p.pid !== 500);
	await procs.reapOwner("w4");
	assert.deepEqual(w.asked.at(-1), [302]);
});
