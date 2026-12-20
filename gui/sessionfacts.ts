import type { Mark } from "../src/netdata.ts";
import type { Activity, Unit as Facts } from "./composer.ts";
import { activityKind } from "./unitstate.ts";
import { liveNote } from "./unitwords.ts";
import { closed } from "./scene.ts";

/** What a tower's service tells the composer: it wakes (never steers), is held, continues a live boss conversation that is not ending, or has only an ally run live. */
export const wakeOf = (service?: { state: string; run?: unknown; allyRuns: unknown[]; conversation?: { closing?: boolean }; bossIn?: unknown }): Pick<Facts, "wakes" | "held" | "conversation" | "allyLive" | "eventRun"> => ({ eventRun: Boolean(service?.bossIn && !service.conversation), wakes: Boolean(service), held: service?.state === "held", conversation: Boolean(service?.conversation && !service.conversation.closing), allyLive: Boolean(service?.allyRuns.length && !service.run) });

// The facts a session's composer reads (its activity ring and words among them), decided once for the session view and Zen's companion. `u` is the net's unit (or the history header's who); none for an ally or event run, which `role` names.
type U = { control?: boolean; ended?: boolean; note?: string; pending?: { answer?: unknown }; service?: Parameters<typeof wakeOf>[0] & { headless?: boolean } };
export const composerUnit = (u: U | undefined, { name, mk, state, online, away, role, head }: { name: string; mk: Mark; state?: string; online: boolean; away?: boolean; role?: string; head?: boolean }): Facts => ({ name, control: Boolean(u?.control), live: !closed(u, state), mark: mk, online, away, answerable: Boolean(u?.pending?.answer), ...wakeOf(u?.service ?? (head ? { state: "absent", allyRuns: [] } : undefined)), head: Boolean(head), ...(u?.service?.headless ? { headless: true } : {}), activity: activityOf(u, state, mk), ally: !u && (role === "ally" || role === "run"), run: !u && role === "run" });
/** The ring follows the original note even when the line says only that the unit waits or failed. */
export function activityOf(u: U | undefined, state: string | undefined, mk: Mark): Activity | undefined {
	const text = liveNote(u, state, mk);
	return text ? { text, mark: mk, kind: activityKind(u?.note) } : undefined;
}
