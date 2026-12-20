import type { Mark } from "../src/netdata.ts";
import { closed } from "./scene.ts";

export const urgent = (mark: Mark) => mark === "waiting" || mark === "error";
export const busy = (mark?: string) => mark === "working" || mark === "commanding";
interface Channel { control?: boolean; ended?: boolean; note?: string }
export const liveMark = (u: Channel | undefined, state: string | undefined, mark: Mark): Mark => closed(u, state) && busy(mark) ? "done" : mark;
export const liveLine = (u: Channel | undefined, state: string | undefined, mark: Mark) => closed(u, state) ? undefined : busy(mark) ? activityNote(u?.note, mark) : urgent(mark) ? { mark } : undefined;

// A monitor alert is not the activity of watching a running monitor. Only the first two colons delimit its fields.
export const monitorNote = (status: "stale" | "error", what: string) => `monitor:${status}:${what}`;
export const activityKind = (note?: string) => note?.startsWith("tool:") ? "tool" : note === "watching a monitor" ? "monitoring" : "thinking";
const fixed: Record<string, Mark> = { idle: "idle", "waiting on a question": "waiting", finished: "done" };
export type ActivityNote = { mark: Mark } | { tool: string } | { stale: boolean; what: string } | { kind: "thinking" | "monitoring" } | { text: string };
export function activityNote(note: string | undefined, mark: Mark): ActivityNote {
	if (!note) return { mark };
	if (note.startsWith("monitor:")) {
		const end = note.indexOf(":", 8);
		return { stale: note.slice(8, end) === "stale", what: note.slice(end + 1) };
	}
	const kind = activityKind(note);
	if (kind === "tool") return { tool: note.slice(5) };
	if (kind === "monitoring" || note === "thinking") return { kind };
	return Object.hasOwn(fixed, note) ? { mark: fixed[note]! } : { text: note };
}
