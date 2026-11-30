import { fileId, successorOf } from "./peertargets.ts";
import { readRecords } from "./roles.ts";

// The rotations of the role records (boss_rotate, docs/specs/2026-11-30-boss-rotate.md): a main that rotated in its own pane marks its record `handedOver` with `rotated: true`, naming the new session.
// A wait card it raised is the new session's: the sb server tells the session its raiser rotated to (waitpress.ts), and boss_wait_ask asks it the cards its predecessors raised. A plain handover is not followed. No pi imports.

/** Each main that rotated, by session id: the session it rotated to. */
export function rotations(stateDir: string): Map<string, string> {
	return new Map(readRecords(stateDir).flatMap(({ record }) => (record.role === "main" && record.handedOver?.rotated === true && typeof record.handedOver.to === "string" ? [[fileId(record.file), record.handedOver.to] as const] : [])));
}
/** The session `id`'s work is in now, after one rotation after another; `id` itself when it never rotated. */
export const rotatedTo = (stateDir: string, id: string): string => successorOf(id, rotations(stateDir), "");
/** The sessions that rotated, one after another, into `id`. */
export function rotatedFrom(stateDir: string, id: string): string[] {
	const back = new Map([...rotations(stateDir)].map(([from, to]) => [to, from] as const)), out: string[] = [];
	for (let at = back.get(id); at !== undefined && at !== id && !out.includes(at); at = back.get(at)) out.push(at);
	return out;
}
