import { DEVICE_FRESH_MS, type MainFacts } from "../capacity.ts";
import { activityMinute } from "../link/activity.ts";

/** A projection of the existing capacity scan for unit-status. Keep neither the session text nor the board's write time. */
export function createMainActivity(now: () => number) {
	let at = 0, times = new Map<string, number>();
	return {
		sample(facts: readonly Pick<MainFacts, "session" | "worked" | "fileMtime" | "movedUnknown">[]) {
			const next = new Map<string, number>();
			for (const main of facts) {
				// A tail containing only stale notices is a known non-move, not a new action at its mtime.
				const move = main.worked ?? (main.movedUnknown ? undefined : main.fileMtime);
				if (move !== undefined && Number.isFinite(move) && move >= 0 && move <= 8.64e15) next.set(main.session, activityMinute(move));
			}
			times = next;
			at = now();
		},
		get: (session: string) => now() - at <= DEVICE_FRESH_MS ? times.get(session) : undefined,
	};
}
