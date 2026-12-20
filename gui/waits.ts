import type { BossWait } from "../src/net.ts";
import { waitSubject } from "../src/waitbudget.ts";
import { waitTime } from "./attention.ts";
import { m } from "./sentences.ts";
export { waitAlerts, type WaitInfo } from "./alerts.ts";

type Opts = { locale?: "en" | "zh-TW" };
/** Hours, then days; nothing under an hour or when the time cannot be read. */
function ageText(n: number, o?: Opts): string | undefined {
	return !(n >= 3600) ? undefined : n < 86_400 ? m.age_h({ n: String(Math.floor(n / 3600)) }, o) : m.age_d({ n: String(Math.floor(n / 86_400)) }, o);
}
export const waitAge = (at: string, now: number, o?: Opts) => ageText(waitTime(at, now).seconds, o);
/** The tower card and comms keep showing parked or answered waits. */
export function waitLine(w: BossWait, now: number, o?: Opts): string {
	const { seconds, stale } = waitTime(w.at, now), since = ageText(seconds, o);
	return [(w.answered ? m.tower_wait_answered : m.tower_waits_for_you)({ text: waitSubject(w) }, o), w.parked && m.wait_parked({}, o), since && m.tower_wait_age({ age: since }, o), stale && m.tower_wait_stale({}, o)].filter(Boolean).join(" · ");
}
