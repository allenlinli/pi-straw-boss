// What `/boss park` needs of sb's subagent host in this process (docs/how-it-works.md#park-and-unpark), kept under one branded global so the main's side (src/park.ts) and the host's surface
// (surface.ts) share it across a `/reload` without importing each other: the host's own cancel (Maestro's `subagent_cancel`, captured as the surface registers it), the runs a park cancelled,
// and the one change a parked run's cancelled result gets before it goes to the model: it says it was parked by the boss, and it wakes nobody.

import { controlsHost, type HostManager } from './rotation.ts';

const SLOT = Symbol.for("pi-straw-boss/host-park");
const REGISTRY = Symbol.for("pi-subagents/runtime");

type Json = Record<string, unknown>;
const obj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/** A cancel's answer as Maestro's `subagent_cancel` gives it. */
export interface CancelResult { content?: unknown; details?: { status?: string; error?: string } }
interface Slot { cancel?: (id: string) => Promise<CancelResult>; parked: Set<string>; /** Runs a close-out cancels with its main (closeout.ts). */ closedOut?: Set<string>; ended?: (id: string) => void }
const slot = (): Slot => ((globalThis as unknown as Record<symbol, Slot | undefined>)[SLOT] ??= { parked: new Set() });

/** The host's cancel, set by the surface each time it registers `subagent_cancel` (a reload registers it again). */
export const setHostCancel = (cancel: (id: string) => Promise<CancelResult>): void => void (slot().cancel = cancel);
/** Cancels the run `id` through the host's own `subagent_cancel`, or rejects when the host registered none in this process. */
export async function hostCancel(id: string, manager?: HostManager): Promise<CancelResult> {
	if (!controlsHost(manager)) throw new Error('This session does not control the subagent host.');
	const cancel = slot().cancel;
	if (!cancel) throw new Error("sb's subagent host is not active in this pi, so it has no subagent to cancel");
	return cancel(id);
}

/** A child this process's host still runs, as a park records it. */
export interface HostChild { id: string; name: string; sessionFile: string; agent?: string; interactive?: true; worktree?: string }
/** The children the host runs for this process, persistent specialists left out; none when no host loaded the registry. */
export function hostChildren(manager?: HostManager): HostChild[] {
	if (!controlsHost(manager)) return [];
	const map = (globalThis as unknown as Record<symbol, { runningSubagents?: unknown } | undefined>)[REGISTRY]?.runningSubagents;
	if (!(map instanceof Map)) return [];
	return [...map.values()].flatMap((r): HostChild[] => {
		if (!obj(r) || typeof r.id !== "string" || typeof r.sessionFile !== "string" || !r.sessionFile || r.persistent === true) return [];
		const tree = obj(r.worktree) && typeof r.worktree.path === "string" ? r.worktree.path : undefined;
		return [{ id: r.id, name: typeof r.name === "string" && r.name ? r.name : "subagent", sessionFile: r.sessionFile, ...(typeof r.agent === "string" && r.agent ? { agent: r.agent } : {}), ...(r.interactive === true ? { interactive: true as const } : {}), ...(tree ? { worktree: tree } : {}) }];
	});
}

/** Marks runs a park is about to cancel; `unmarkParked` takes one back when its cancel did not happen. */
export const markParked = (ids: readonly string[]): void => ids.forEach((id) => slot().parked.add(id));
export const unmarkParked = (id: string): void => void (slot().parked.delete(id), slot().closedOut?.delete(id));
/** Marks runs a close-out is about to cancel with its main (docs/specs/2026-12-01-straggler-rescue.md §5): their cancelled result is reworded and wakes nobody. */
export const markClosedOut = (ids: readonly string[]): void => ids.forEach((id) => (slot().closedOut ??= new Set()).add(id));

/** Who hears that a marked run ended by itself (its own result, not its cancel): the main's park (park.ts), set again at each load. */
export const onParkedEnd = (cb: (id: string) => void): void => void (slot().ended = cb);
/** A marked run's own end, after it went out (a cancel left unconfirmed, then the child finished): it is unmarked and its record entry flagged finished, so an unpark does not resume it. */
export function parkedEnded(message: { customType?: string; details?: unknown }): void {
	const d = message.details;
	if ((message.customType !== "subagent_result" && message.customType !== "subagent_ping") || !obj(d) || typeof d.id !== "string" || d.error === "cancelled" || !slot().parked.delete(d.id)) return;
	try { slot().ended?.(d.id); } catch { /* the record is the park's; a failed write must not reach Maestro, which would send the end again */ }
}

export const PARKED_NOTE = "Straw Boss: parked by the boss.";
export const parkedText = (name: string) =>
	`${PARKED_NOTE} ${JSON.stringify(name)} was parked with /boss park to relieve the machine's load: it did not fail, and nothing waits on it to be reported. Do not report it, or the todos it blocks, as failed or cancelled, and do not resume or replace it: /boss unpark resumes it, and its result comes to you then.`;

export const CLOSED_OUT_NOTE = "Straw Boss: closed with its main; the tower decides who continues it.";
/** A parked or closed-out run's cancelled result, reworded, to be sent without a turn; undefined for every other message, which goes out as Maestro sent it. The sender unmarks the run once the send went (Maestro retries a send that throws). */
export function parkedResult<M extends { customType?: string; content?: unknown; details?: unknown }>(message: M): M | undefined {
	const d = message.details;
	if (message.customType !== "subagent_result" || !obj(d) || d.error !== "cancelled" || typeof d.id !== "string") return undefined;
	const name = typeof d.name === "string" && d.name ? d.name : "subagent";
	if (slot().closedOut?.has(d.id)) return { ...message, content: [{ type: "text", text: `${CLOSED_OUT_NOTE} ${JSON.stringify(name)}` }], details: { ...d, closedOut: true, resultContent: CLOSED_OUT_NOTE } };
	if (!slot().parked.has(d.id)) return undefined;
	const text = parkedText(name);
	return { ...message, content: [{ type: "text", text }], details: { ...d, parked: true, resultContent: text } };
}
