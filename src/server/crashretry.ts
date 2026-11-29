import { availableParallelism, loadavg } from "node:os";

const MINUTE = 60_000;
export const DEFAULT_RETRY_LOAD = 2;
export const systemLoadPerCore = () => loadavg()[0]! / availableParallelism();

/** Kept until the first successful local run. A failed probe re-holds after one crash, even outside the original crash window. */
export interface CrashRetry { delay: number; due?: number }
export const nextHold = (now: number, previous?: CrashRetry): CrashRetry => {
	const delay = Math.min(previous ? previous.delay * 2 : 5 * MINUTE, 30 * MINUTE);
	return { delay, due: now + delay };
};
export const checkLoadAgain = (now: number) => now + MINUTE;
export const retryText = (at: number) => `The tower is held after repeated crashes. The queue is kept; retrying at ${new Date(at).toTimeString().slice(0, 5)} if machine load permits.`;
