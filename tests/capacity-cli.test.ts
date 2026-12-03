import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runCapacity } from "../src/server/capcli.ts";
import { dayOf } from "../src/server/loadsampler.ts";

// `cli.mjs capacity load` and `capacity waits` (docs/specs/2026-12-03-priority-load.md §10): the hourly load, memory, swap and server health from the load monitor's day files, and the hours at each
// level with the admission waits per tier from server.log.

const MIN = 60_000, NOW = new Date(2026, 11, 3, 14, 30).getTime();
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function world() {
	const root = mkdtempSync(join(tmpdir(), "psb-capcli-")), load = join(root, "capacity", "load");
	dirs.push(root);
	mkdirSync(load, { recursive: true });
	const out: string[] = [], err: string[] = [];
	const lines = (at: number, n: number, f: (i: number) => Record<string, unknown>) => {
		const rows = Array.from({ length: n }, (_, i) => JSON.stringify({ t: new Date(at + i * MIN).toISOString(), ...f(i) }));
		writeFileSync(join(load, `${dayOf(at)}.jsonl`), `${rows.join("\n")}\nnot json\n`, { flag: "a" });
	};
	const run = (...argv: string[]) => runCapacity(argv, { stateDir: root, logFile: join(root, "server.log"), now: () => NOW, out: (t) => void out.push(t), err: (t) => void err.push(t) });
	return { root, out, err, lines, run };
}

test("capacity load prints one row per hour from the day files, and --json the same rows", async () => {
	const w = world();
	w.lines(new Date(2026, 11, 2, 9, 0).getTime(), 3, () => ({ load1: 99, cores: 14, level: "red" })); // older than 24 h: left out
	w.lines(new Date(2026, 11, 3, 12, 0).getTime(), 60, (i) => ({ load1: 20 + i / 10, cores: 14, memPct: 30 - i / 10, swapMb: 12000 + i, level: i < 30 ? "amber" : "red", serverCpuPct: 4, serverRssMb: 300 + i, lagMaxMs: i === 7 ? 1500 : 30 }));
	w.lines(new Date(2026, 11, 3, 13, 0).getTime(), 2, () => ({ busyPct: 50, memPct: 60, level: "green" }));
	assert.equal(await w.run("load", "--json"), 0);
	const rows = JSON.parse(w.out.join("")) as Record<string, unknown>[];
	assert.equal(rows.length, 2);
	assert.deepEqual(rows[0], { hour: "2026-12-03 12:00", samples: 60, load1Avg: 22.95, load1Max: 25.9, cores: 14, memMinPct: 24.1, swapMaxMb: 12059, minutes: { green: 0, amber: 30, red: 30 }, serverCpuAvgPct: 4, serverRssMaxMb: 359, lagMaxMs: 1500 });
	assert.deepEqual(rows[1], { hour: "2026-12-03 13:00", samples: 2, busyAvgPct: 50, busyMaxPct: 50, memMinPct: 60, minutes: { green: 2, amber: 0, red: 0 } });
	w.out.length = 0;
	assert.equal(await w.run("load", "--since", "3h"), 0);
	const text = w.out.join("");
	assert.match(text, /^hour /);
	assert.match(text, /2026-12-03 12:00 .*load 22\.95 \/ 25\.9 on 14/);
	assert.match(text, /red 30m/);
});

test("capacity waits prints the hours at each level and the admission waits per tier from server.log", async () => {
	const w = world();
	w.lines(new Date(2026, 11, 3, 10, 0).getTime(), 120, (i) => ({ level: i < 60 ? "green" : "red" }));
	const iso = (h: number) => new Date(2026, 11, 3, h).toISOString();
	writeFileSync(join(w.root, "server.log"), [
		`${iso(11)} admit-granted id=q1 tier=high waitedMs=60000 level=amber`,
		`${iso(11)} admit-granted id=q2 tier=high waitedMs=1800000 level=green`,
		`${iso(12)} admit-granted id=q3 tier=low waitedMs=7200000 level=green`,
		`${new Date(2026, 11, 1).toISOString()} admit-granted id=q0 tier=low waitedMs=1 level=green`,
		`${iso(12)} capacity-pressure level=red`,
	].join("\n"));
	assert.equal(await w.run("waits", "--json"), 0);
	const r = JSON.parse(w.out.join("")) as { hours: Record<string, number>; tiers: Record<string, unknown> };
	assert.deepEqual(r.hours, { green: 1, amber: 0, red: 1 });
	assert.deepEqual(r.tiers, { high: { n: 2, p50Ms: 60000, p95Ms: 1800000, maxMs: 1800000 }, low: { n: 1, p50Ms: 7200000, p95Ms: 7200000, maxMs: 7200000 } });
	w.out.length = 0;
	rmSync(join(w.root, "server.log"));
	assert.equal(await w.run("waits"), 0);
	assert.match(w.out.join(""), /green 1\.0 h · amber 0\.0 h · red 1\.0 h/);
	assert.match(w.out.join(""), /no admission waits recorded/);
});

test("usage: an unknown word or a bad --since is exit 2; no samples yet is said, not an error", async () => {
	const w = world();
	assert.equal(await w.run("nope"), 2);
	assert.equal(await w.run("load", "--since", "soon"), 2);
	assert.match(w.err.join(""), /usage: cli\.mjs capacity/);
	rmSync(join(w.root, "capacity"), { recursive: true });
	assert.equal(await w.run("load"), 0);
	assert.match(w.out.join(""), /no load samples/);
});

// Review F004: a day file is named by the local date when it was written, which a time-zone change or a clock step can put a day off the sample's own: the files from the day before the span are read too.
test("a sample inside the span is read from the file of the day before it", async () => {
	const w = world();
	writeFileSync(join(w.root, "capacity", "load", `${dayOf(NOW - 86_400_000)}.jsonl`), `${JSON.stringify({ t: new Date(NOW - 30 * MIN).toISOString(), load1: 5, cores: 14, level: "green" })}\n`);
	assert.equal(await w.run("load", "--since", "1h", "--json"), 0);
	const rows = JSON.parse(w.out.join("")) as { samples: number }[];
	assert.deepEqual(rows.map((r) => r.samples), [1]);
});
