import type { BossWait, Unit } from "../src/contracts/snapshot.ts";
import { WAIT_FRESH_MS } from "../src/waitlapse.ts";

type Signal = Pick<Unit, "mark" | "pending">;
export type NoticeKind = "waiting" | "error" | "done";
/** A pending dialog takes precedence over any mark. Only questions take the front of the queue and ring. */
export const noticeKind = (a: Signal): NoticeKind | undefined => a.mark === "waiting" || a.pending ? "waiting" : a.mark === "error" || a.mark === "done" ? a.mark : undefined;
export const rankOf = (a: Signal) => noticeKind(a) === "waiting" ? 0 : 1;
export const waitingOf = <T extends Signal>(all: Iterable<T>): T[] => [...all].filter(a => rankOf(a) === 0);

/** Load existing questions, not old failures or finishes. Later a change of mark counts even between questions. */
export function arrivals<T extends Signal & { key: string }>(before: ReadonlyMap<string, Signal> | undefined, now: ReadonlyMap<string, T>): T[] {
	if (before === undefined) return waitingOf(now.values());
	return [...now.values()].filter(a => {
		const old = before.get(a.key), kind = noticeKind(a);
		if (kind === undefined) return false;
		return !old || old.mark !== a.mark || (kind === "waiting" && rankOf(old) !== 0);
	});
}

export const waitKey = (ws: string, id: string) => `wait\u001f${ws}\u001f${id}`;
/** An unreadable time is neither fresh enough to alert nor known to be stale. */
export function waitTime(at: string, now: number) {
	const since = Date.parse(at), ms = now - since;
	return { since, seconds: ms / 1000, fresh: ms < WAIT_FRESH_MS, stale: ms >= WAIT_FRESH_MS };
}
export function waitAlertSince(w: BossWait, now: number): number | undefined {
	const { fresh, since } = waitTime(w.at, now);
	return fresh && !w.answered && !w.state && !w.parked && !w.listed ? since : undefined;
}
