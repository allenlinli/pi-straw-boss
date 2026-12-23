import assert from "node:assert/strict";
import { test } from "node:test";
import { dayOf, live } from "./car-random.ts";

// Random days of a car's sender (car-random.ts), the same ones at each run. The first four failed on R4-F001 and R4-F002 (docs/specs/2026-12-23-car-settle.md, "Where the work is now"), the other two on steps lost at a wrap and on
// a correction lost over two rotations.

for (const seed of [40322, 40542, 20239, 2272, 31281, 30769]) test(`day ${seed}, which once failed`, async () => assert.deepEqual(await live(dayOf(seed)), []));
test("twenty-four more days", async () => { for (let seed = 1; seed <= 24; seed++) assert.deepEqual(await live(dayOf(seed)), [], `seed ${seed}`); });
