/** The box shares only the minute, not the exact time of a session event. */
export const MINUTE_MS = 60_000;
export const activityMinute = (at: number) => Math.floor(at / MINUTE_MS) * MINUTE_MS;
export const activityAge = (active: number | undefined, now: number): { activeMinutesAgo?: number } =>
	active === undefined ? {} : { activeMinutesAgo: Math.max(0, Math.floor((now - active) / MINUTE_MS)) };
