import { underLoad } from "./load.ts";
import type { Slot } from "./record.ts";
import type { Active, Timers } from "./runtypes.ts";
import { type RunRecord, writeRun } from "./towerrunstore.ts";

// The run id is the owner on each taken event. Its one clock belongs on the run, not on all those events.
// Expiry fences the owner; only the watch's process check can give its seat and events to a successor.
export function createRunLease(slot: Slot, t: Timers, now: () => number, load: () => number, error: (code: string, text: string) => void) {
	const interval = Math.max(1, Math.floor(t.lost / 6));
	const sleepGap = Math.max(t.lost, 10 * t.watch);
	let lastTick: number | undefined;
	const beginTick = () => {
		const last = lastTick;
		lastTick = undefined; // time inside a slow tick is awake time
		return last;
	};
	const endTick = (watching: boolean) => { lastTick = watching ? now() : undefined; };
	// A failed checkpoint must neither abort registration halfway through attach nor move a legacy run's deadline on retry.
	const retryAt = new WeakMap<RunRecord, number>();
	const persist = (rec: RunRecord) => {
		try {
			writeRun(slot, rec);
			retryAt.delete(rec);
		} catch (cause) {
			retryAt.set(rec, now() + interval);
			error("run-record", (cause as Error).message);
		}
	};
	const restore = (rec: RunRecord) => {
		// An old build (or a start interrupted before claim) left no heartbeat. Grant its old reconnect window once.
		if (!Number.isFinite(rec.lease?.at)) {
			rec.lease = { at: now() };
			persist(rec);
		}
		const { at, slept, lostAtLoad } = rec.lease!;
		return { lastPoll: at, slept, lostAtLoad, recovering: true as const };
	};
	const stamp = (a: Active) => ({ at: a.lastPoll, ...(a.slept ? { slept: a.slept } : {}), ...(a.lostAtLoad === undefined ? {} : { lostAtLoad: a.lostAtLoad }) });
	// Coalesce the 1 s polls (5 s at the default lost window). A clean stop flushes the tail, never the time of the stop.
	const checkpoint = (a: Active, force = false) => {
		if (a.headless || a.ended || !a.rec.lease) return;
		const retry = retryAt.get(a.rec);
		if (!force && (retry === undefined ? a.lastPoll - a.rec.lease.at < interval : now() < retry)) return;
		a.rec.lease = stamp(a);
		persist(a.rec);
	};
	const flush = (a: Active, stopping = false) => {
		if (retryAt.has(a.rec) || (stopping && a.token && a.rec.lease?.at !== a.lastPoll)) checkpoint(a, stopping);
	};
	const expired = (a: Active) => {
		if (a.lostAtLoad !== undefined) return true;
		if (!a.rec.lease || a.closing !== undefined || a.terminating !== undefined) return false;
		const at = now();
		// Requests may be serviced before the watch's first tick after waking. Let it account for the gap first.
		if (at - a.lastPoll <= t.lost || (lastTick !== undefined && at - lastTick > sleepGap)) return false;
		const perCore = load();
		if (at - a.lastPoll <= underLoad(t.lost, perCore)) return false;
		a.lostAtLoad = perCore;
		checkpoint(a, true); // a later restart at a higher load must not reopen a lost claim
		return true;
	};
	return { restore, checkpoint, flush, expired, stamp, sleepGap, beginTick, endTick };
}
