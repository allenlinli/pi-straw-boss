import { StoreBusy } from "@weihung1017/work-store";
import { ticketOf } from "../claims.ts";
import { lineageHead } from "./lineage.ts";
import type { Item } from "./rule.ts";
import { returnItem as returnClaim, returnUnheld as returnLost } from "./store.ts";
import { releaseTicket } from "./tickets.ts";

// Work that goes into the pool takes its ticket along (docs/specs/2026-12-24-claims.md, "Giving back"): with the local claim left behind, no other main could claim the item, nor the first one take it back. Every way into the pool
// passes here: a move (movejournal.ts, by post.ts), a post, a return, a lease that ran out (tests/imports.test.ts holds the callers to it). Only this computer's claim file goes; nothing at the tracker changes.

const WAIT_MS = 200;
type Task = { subject?: unknown; metadata?: unknown };
/** The ticket a task carries, whole: `ticketOf` cuts a long id for display. */
const carried = (t: Task) => { const id = (t.metadata as { ticket?: unknown } | undefined)?.ticket; return typeof id === "string" && id.trim() ? id.trim() : undefined; };
/** Frees the claim `session`, its predecessor or its successor holds on the ticket the task names, when it was made before `before`. A claim file that is busy throws; one that does not read stays. */
export function freeTicket(stateDir: string, key: string, task: Task, session: string, before?: number): boolean {
	const ticket = carried(task) ?? ticketOf({ subject: String(task.subject ?? ""), metadata: task.metadata });
	if (ticket === undefined) return false;
	const head = lineageHead(stateDir, session);
	return releaseTicket(stateDir, key, ticket, (holder) => lineageHead(stateDir, holder) === head, before, WAIT_MS);
}
/** The item is open again already: a claim file somebody writes at this moment is no reason to say otherwise. */
export const ticketGone = (stateDir: string, key: string, task: Task, session: string) => { try { freeTicket(stateDir, key, task, session); } catch (error) { if (!(error instanceof StoreBusy)) throw error; } };

/** store.ts `returnItem`, with the holder's claim on the ticket. A claim that never came to work (no room, a main that did not open) held none. */
export function returnItem(stateDir: string, key: string, id: string, o: Parameters<typeof returnClaim>[3]): Item | undefined {
	const next = returnClaim(stateDir, key, id, o), by = next?.last?.by;
	if (next?.state === "open" && by && !o.uncounted && !o.release) ticketGone(stateDir, key, o.copy ?? next.task, by); // the holder may have named the ticket on its copy alone
	return next;
}
export function returnUnheld(stateDir: string, key: string, id: string, now: number, why: string): Item | undefined {
	const next = returnLost(stateDir, key, id, now, why);
	if (next?.last?.by) ticketGone(stateDir, key, next.task, next.last.by);
	return next;
}
