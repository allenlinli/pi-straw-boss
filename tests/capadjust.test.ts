import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ADJUST_FILE, applyAdjust, bandOf, readAdjust } from "../src/capadjust.ts";
import { capLine, capSection, joinCaps, readBudget } from "../src/capacity.ts";
import { admitPoints, deviceRoom } from "../src/workercap.ts";
import { createReservations } from "../src/capres.ts";

// A2 (the boss's decision, 2026-12-06): a standing main may move a linked box's worker cap by up to ±2 within the box's capacity, without asking the boss. The box keeps the adjustment in
// `<state>/capacity/_adjust.json` relative to the boss's `capacity.budget` (its base), inside [max(1, base−2), base+2] and under an optional `capacity.max`; a change of the base voids it and removes
// the file (review R-F006); the lowest cap is 1 (review R-F007). Every reader of the budget (admission, the device row, the board) reads the adjusted figure.

const NOW = 1_764_633_600_000;
const by = { device: "aaaaaaaaaaaaaaaaaaaaaaaaaa", label: "mac", main: "standing" };
let state = "";
const config = (capacity: Record<string, unknown>) => writeFileSync(join(state, "config.json"), JSON.stringify({ capacity }));
beforeEach(() => {
	state = mkdtempSync(join(tmpdir(), "psb-capadjust-"));
	mkdirSync(join(state, "board"));
});
afterEach(() => rmSync(state, { recursive: true, force: true }));

test("the band: two either way of the base, never below 1, and under capacity.max, which never caps the boss's own base", () => {
	assert.deepEqual(bandOf(4), { lo: 2, hi: 6 });
	assert.deepEqual(bandOf(2), { lo: 1, hi: 4 }, "review R-F007: never below 1");
	assert.deepEqual(bandOf(1), { lo: 1, hi: 3 });
	assert.deepEqual(bandOf(0.5), { lo: 0.5, hi: 2.5 }, "a base at or under 1 has no room down");
	assert.deepEqual(bandOf(4, 5), { lo: 2, hi: 5 });
	assert.deepEqual(bandOf(4, 3), { lo: 2, hi: 4 });
});

test("an adjustment is relative to the base, so repeating one does not drift; beyond ±2 or out of the band is refused and names the boss; 0 clears it", () => {
	config({ budget: 4 });
	assert.equal(readBudget(state), 4);
	const up = applyAdjust(state, { delta: 1, by, why: "a backlog of 6 ready" }, NOW);
	assert.deepEqual(up, { ok: true, value: 5, base: 4, delta: 1 });
	assert.equal(applyAdjust(state, { delta: 1, by, why: "again" }, NOW + 1).ok, true);
	assert.equal(readBudget(state), 5, "a second +1 is still base + 1");
	assert.deepEqual(readAdjust(state), { v: 1, base: 4, delta: 1, by, why: "again", at: NOW + 1 });
	const over = applyAdjust(state, { delta: 3, by, why: "more" }, NOW);
	assert.equal(over.ok, false);
	assert.match(!over.ok ? over.error : "", /at most 2 either way of the boss's capacity\.budget \(4\).*the boss/);
	assert.equal(readBudget(state), 5, "a refusal leaves the adjustment in force");
	config({ budget: 4, max: 5 });
	assert.match(((r) => (r.ok ? "" : r.error))(applyAdjust(state, { delta: 2, by, why: "x" }, NOW)), /capacity\.max \(5\)/);
	assert.deepEqual(applyAdjust(state, { delta: -2, by, why: "load" }, NOW), { ok: true, value: 2, base: 4, delta: -2 });
	assert.deepEqual(applyAdjust(state, { delta: 0, by, why: "back" }, NOW), { ok: true, value: 4, base: 4, delta: 0, cleared: true });
	assert.equal(readAdjust(state), undefined);
	assert.equal(readBudget(state), 4);
	assert.equal(applyAdjust(state, { delta: 0.5, by, why: "" }, NOW).ok, false, "a reason is required");
	assert.equal(applyAdjust(state, { delta: Number.NaN, by, why: "x" }, NOW).ok, false);
});

test("with no capacity.budget there is nothing to adjust; the lowest cap is 1; a boss change of the budget voids the adjustment for good; a lower max clamps it", () => {
	config({});
	assert.match(((r) => (r.ok ? "" : r.error))(applyAdjust(state, { delta: 1, by, why: "x" }, NOW)), /no capacity\.budget/);
	config({ budget: 2 });
	assert.match(((r) => (r.ok ? "" : r.error))(applyAdjust(state, { delta: -2, by, why: "the box is swapping" }, NOW)), /outside this box's band, 1 to 4/, "review R-F007: never below 1");
	assert.equal(applyAdjust(state, { delta: -1, by, why: "the box is swapping" }, NOW).ok, true);
	assert.equal(readBudget(state), 1);
	const room = deviceRoom(state, () => "m1", () => false);
	assert.equal(room.budget(), 1);
	const store = createReservations(join(state, "capacity"), () => NOW);
	assert.ok("refusal" in admitPoints({ room: () => ({ points: 1, at: Date.now(), mains: [{ session: "m1", workers: [] }] }), store }, room.budget()!, 0.25, { session: "m1", worker: "w" }), "a box at its cap of 1 takes no more");
	writeFileSync(join(state, "config.json"), "{not json");
	assert.notEqual(readAdjust(state, { budget: 2 }), undefined, "a config that cannot be read voids nothing");
	assert.equal(existsSync(join(state, "capacity", ADJUST_FILE)), true);
	config({ budget: 3 });
	assert.equal(readAdjust(state), undefined, "the boss moved the base: the adjustment is void");
	assert.equal(existsSync(join(state, "capacity", ADJUST_FILE)), false, "review R-F006: and its file is gone");
	config({ budget: 2 });
	assert.equal(readAdjust(state), undefined, "putting the old base back does not revive it");
	assert.equal(readBudget(state), 2);
	config({ budget: 3 });
	assert.equal(readBudget(state), 3);
	config({ budget: 0 });
	assert.equal(readBudget(state), undefined, "a config 0 is still unset");
	config({ budget: 4 });
	assert.equal(applyAdjust(state, { delta: 2, by, why: "x" }, NOW).ok, true);
	config({ budget: 4, max: 5 });
	assert.equal(readBudget(state), 5, "a max set later clamps the adjustment");
});

test("the device row carries the adjustment: the line and board_read name the base, the change and who made it", () => {
	const adjust = { base: 4, delta: 1, by, why: "a backlog", at: NOW - 60_000 };
	const d = joinCaps({ mains: [], caps: [], budget: 5, adjust, load1: 0.2, cores: 8, unattended: true, now: NOW });
	assert.deepEqual(d.adjust, adjust);
	assert.match(capLine(d, NOW), /^capacity 0 \/ 5 pts \(boss 4, \+1 by mac · standing\) · load/);
	assert.match(capLine({ ...d, adjust: { ...adjust, delta: -2 }, budget: 2 }, NOW), /\(boss 4, -2 by mac · standing\)/);
	assert.deepEqual(capSection(d, NOW, new Set()).adjust, { base: 4, delta: 1, by: "mac · standing", why: "a backlog", secondsAgo: 60 });
	assert.equal(capSection({ ...d, adjust: undefined }, NOW, new Set()).adjust, undefined);
});
