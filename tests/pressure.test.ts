import assert from "node:assert/strict";
import { test } from "node:test";
import { type PressureReading, type PressureState, pressureOf } from "../src/capacity.ts";

// The pressure level (docs/specs/2026-12-03-priority-load.md §3): green, amber, red from the CPU (load per core, or the busy share on Windows) and the memory available, with hysteresis between
// each enter and leave figure and a dwell, the least time a level holds once entered. One reading a minute on a fake clock.

const MIN = 60_000, T0 = Date.parse("2026-12-03T04:00:00Z"), CORES = 14;
/** A reading at `perCore` load per core (14 cores) and `mem` percent of memory available. */
const at = (perCore: number, mem = 60): PressureReading => ({ load1: perCore * CORES, cores: CORES, memPct: mem });
/** Steps the level one minute per reading from `from`, and returns the level after each. */
function walk(readings: readonly PressureReading[], from?: PressureState, start = T0): { levels: string[]; state: PressureState } {
	let state = from, levels: string[] = [];
	readings.forEach((r, i) => { state = pressureOf(state, r, start + i * MIN); levels.push(state.level); });
	return { levels, state: state! };
}
const times = <T>(n: number, x: T): T[] => Array.from({ length: n }, () => x);
/** A state that has been at `level` since long ago, with readings that kept it there. */
const held = (level: "amber" | "red"): PressureState => walk(times(level === "red" ? 20 : 3, at(level === "red" ? 2.5 : 1.2))).state;

test("swap growth and PSI can enter red without CPU pressure; swap size alone cannot", () => {
	for (const r of [{ swapGrowPct: 5 }, { psiFull60: 6 }]) assert.equal(walk(times(4, r)).levels[3], "red");
	assert.deepEqual(walk(times(20, { swapPct: 60 })).levels, ["green", ...times(19, "amber")]);
	assert.deepEqual(walk([ ...times(4, { swapGrowPct: 5 }), ...times(2, { swapGrowPct: 2.5 }), ...times(11, { swapGrowPct: 2.49 }) ]).levels.slice(4), [...times(12, "red"), "amber"]);
	assert.deepEqual(walk(times(10, { swapPct: NaN, swapGrowPct: Infinity, psiSome60: NaN, psiFull60: Infinity })).levels, times(10, "green"));
});

test("green stays green below the amber figures, and with every signal unknown", () => {
	assert.deepEqual(walk(times(30, at(0.9, 30))).levels, times(30, "green"));
	assert.deepEqual(walk(times(10, {})).levels, times(10, "green"), "nothing read: green");
	assert.deepEqual(walk(times(10, { cores: CORES, memPct: 5 }).map((r) => ({ ...r, memPct: Number.NaN }))).levels, times(10, "green"), "a reading that is not a number: green");
});

test("amber is entered on 2 samples in a row at 1 per core, or under 25 % memory, never on one", () => {
	assert.deepEqual(walk([at(1.0), at(0.5), at(1.0), at(0.5), at(1.0), at(1.0)]).levels, ["green", "green", "green", "green", "green", "amber"]);
	assert.deepEqual(walk([at(0.2, 24), at(0.2, 24)]).levels, ["green", "amber"]);
	assert.deepEqual(walk([at(0.2, 25), at(0.2, 25)]).levels, ["green", "green"], "25 % is not under 25 %");
});

test("red is entered after 3 minutes at 2 per core or under 10 % memory, not before", () => {
	assert.deepEqual(walk(times(5, at(2.0))).levels, ["green", "amber", "amber", "red", "red"]);
	assert.deepEqual(walk(times(5, at(0.3, 9))).levels, ["green", "amber", "amber", "red", "red"]);
	// A dip under 2 per core starts the 3 minutes again.
	assert.deepEqual(walk([at(2.2), at(2.2), at(1.9), at(2.2), at(2.2), at(2.2), at(2.2)]).levels, ["green", "amber", "amber", "amber", "amber", "amber", "red"]);
});

test("red leaves only below 1.75 per core and 13 % memory held 10 minutes, and only to amber", () => {
	const red = held("red");
	const out = walk(times(12, at(0.1, 80)), red, red.since + 30 * MIN);
	assert.deepEqual(out.levels, [...times(10, "red"), "amber", "amber"], "10 minutes clear, then amber, never green");
	// 1.8 per core is under the enter figure but not under the leave one: red holds.
	assert.deepEqual(walk(times(30, at(1.8)), red, red.since + 30 * MIN).levels, times(30, "red"));
	// Memory at 12 % holds red, though the CPU is clear.
	assert.deepEqual(walk(times(30, at(0.5, 12)), red, red.since + 30 * MIN).levels, times(30, "red"));
	// One sample back over the leave figure restarts the 10 minutes.
	assert.deepEqual(walk([...times(9, at(1)), at(1.8), ...times(10, at(1)), at(1)], red, red.since + 30 * MIN).levels, [...times(20, "red"), "amber"]);
});

test("amber leaves to green below 0.85 per core and 30 % memory held 5 minutes", () => {
	const amber = held("amber");
	assert.deepEqual(walk(times(7, at(0.5)), amber, amber.since + 20 * MIN).levels, [...times(5, "amber"), "green", "green"]);
	assert.deepEqual(walk(times(30, at(0.9)), amber, amber.since + 20 * MIN).levels, times(30, "amber"), "0.9 per core: between the figures, amber holds");
	assert.deepEqual(walk(times(30, at(0.5, 28)), amber, amber.since + 20 * MIN).levels, times(30, "amber"), "28 % memory: between 25 and 30, amber holds");
});

test("a level holds for its dwell even when the readings clear at once", () => {
	// Red entered, and the load falls at once: red holds 10 minutes from its entry, though the readings were clear sooner.
	const into = walk([...times(4, at(2.5)), ...times(20, at(0.1))]);
	assert.deepEqual(into.levels.slice(0, 4), ["green", "amber", "amber", "red"]);
	const redFor = into.levels.filter((l) => l === "red").length;
	assert.ok(redFor >= 10, `red held ${redFor} minutes`);
	// Amber left red with clear readings: it holds its own 5 minutes before green.
	const after = into.levels.slice(3 + redFor);
	assert.deepEqual(after.slice(0, 6), [...times(5, "amber"), "green"]);
	// Amber entered on two samples, then clear readings: amber for 5 minutes.
	assert.deepEqual(walk([at(1.1), at(1.1), ...times(7, at(0.1))]).levels, ["green", ...times(6, "amber"), "green", "green"], "clear from its second minute: 5 minutes clear, then green");
});

test("no change while the readings hover between the enter and leave figures", () => {
	const hover = [0.86, 0.99, 0.9, 0.95, 0.88, 0.97].map((x) => at(x));
	assert.deepEqual(walk(times(5, hover).flat()).levels, times(30, "green"), "from green: under 1 per core never enters amber");
	const amber = held("amber");
	assert.deepEqual(walk([...times(5, hover).flat(), ...[1.8, 1.9, 1.76, 1.99].map((x) => at(x))], amber, amber.since + 20 * MIN).levels, times(34, "amber"), "from amber: never green, never red");
	const red = held("red");
	assert.deepEqual(walk(times(40, [1.8, 1.99, 1.76].map((x) => at(x))).flat(), red, red.since + 30 * MIN).levels, times(120, "red"), "from red: between 1.75 and 2 it stays red");
});

test("on Windows the busy share stands for the load: amber at 85 %, red at 97 %, red leaves below 90 %, amber below 75 %", () => {
	const busy = (b: number, mem = 60): PressureReading => ({ load1: 0, cores: CORES, busyPct: b, memPct: mem });
	assert.deepEqual(walk(times(5, busy(97))).levels, ["green", "amber", "amber", "red", "red"]);
	assert.deepEqual(walk(times(5, busy(84))).levels, times(5, "green"));
	const red = walk(times(20, busy(99))).state;
	assert.deepEqual(walk(times(30, busy(92)), red, red.since + 30 * MIN).levels, times(30, "red"));
	assert.deepEqual(walk(times(11, busy(89)), red, red.since + 30 * MIN).levels, [...times(10, "red"), "amber"]);
	const amber = walk(times(3, busy(90))).state;
	assert.deepEqual(walk(times(30, busy(80)), amber, amber.since + 20 * MIN).levels, times(30, "amber"));
	assert.deepEqual(walk(times(6, busy(70)), amber, amber.since + 20 * MIN).levels, [...times(5, "amber"), "green"]);
});

test("a signal that turns unknown counts as green: it neither enters a level nor holds one", () => {
	const red = held("red");
	assert.deepEqual(walk(times(11, {}), red, red.since + 30 * MIN).levels, [...times(10, "red"), "amber"]);
	assert.deepEqual(walk(times(5, { memPct: 5 })).levels, ["green", "amber", "amber", "red", "red"], "the memory alone, with no CPU reading");
});
