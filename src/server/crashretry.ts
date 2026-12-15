import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Slot } from "./record.ts";
import { ensureDir, towerDir, writeDurable } from "./towerstore.ts";
import { systemLoadPerCore } from "./load.ts";

const MINUTE = 60_000;
export const DEFAULT_RETRY_LOAD = 2;
export { systemLoadPerCore };

/** Kept until the first successful local run. A failed probe re-holds after one crash, even outside the original crash window. */
export interface CrashRetry { delay: number; due?: number; run?: string }
const file = (slot: Slot, ws: string) => join(towerDir(slot, ws), "crash-retry.json");
export function readRecovery(slot: Slot, ws: string): CrashRetry | undefined {
	let text: string;
	try { text = readFileSync(file(slot, ws), "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
	const r = JSON.parse(text) as CrashRetry;
	if (![5, 10, 20, 30].some(m => r?.delay === m * MINUTE) || (r.due !== undefined && !Number.isSafeInteger(r.due)) || (r.run !== undefined && typeof r.run !== "string")) throw new Error("Invalid tower crash retry state");
	return r;
}
export function saveRecovery(slot: Slot, ws: string, recovery?: CrashRetry) {
	if (recovery) { ensureDir(towerDir(slot, ws)); writeDurable(file(slot, ws), recovery); }
	else rmSync(file(slot, ws), { force: true });
}
export const nextHold = (now: number, previous?: CrashRetry): CrashRetry => {
	const delay = Math.min(previous ? previous.delay * 2 : 5 * MINUTE, 30 * MINUTE);
	return { delay, due: now + delay };
};
export const checkLoadAgain = (now: number) => now + MINUTE;
export const retryText = (at: number) => `The tower is held after repeated crashes. The queue is kept; retrying at ${new Date(at).toTimeString().slice(0, 5)} if machine load permits.`;
