import type { BossWait } from "../src/contracts/snapshot.ts";
import { waitSubject } from "../src/waitbudget.ts";
import { waitTime } from "./attention.ts";
import { m } from "./sentences.ts";
export { waitAlerts, type WaitInfo } from "./waitalerts.ts";
type Opts = { locale?: "en" | "zh-TW" };
const ageText = (n: number, o?: Opts) => !(n >= 3600) ? undefined : n < 86_400 ? m.age_h({ n: String(Math.floor(n / 3600)) }, o) : m.age_d({ n: String(Math.floor(n / 86_400)) }, o);
export const waitAge = (at: string, now: number, o?: Opts) => ageText(waitTime(at, now).seconds, o);
/** Tower memory (docs/specs/2026-10-26-sb-backend.md, Waits): card and comms keep unanswered and answered waits until resolved.
 * Auto mode parks waits for the boss's return: visible here, no dock, count, notification, sound or Zen cue (2026-11-09-auto-mode.md D8). */
export function waitLine(w: BossWait, now: number, o?: Opts): string {
	const { seconds, stale } = waitTime(w.at, now), since = ageText(seconds, o);
	return [(w.answered ? m.tower_wait_answered : m.tower_waits_for_you)({ text: waitSubject(w) }, o), w.parked && m.wait_parked({}, o), since && m.tower_wait_age({ age: since }, o), stale && m.tower_wait_stale({}, o)].filter(Boolean).join(" · ");
}
