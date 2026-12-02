import { randomUUID } from "node:crypto";
import { claimedText, type Item } from "./rule.ts";
import { type ClaimInput, claimItem, findItem, returnItem } from "./store.ts";

// Opening a main for a pool item (docs/specs/2026-12-02-todo-pool.md §4, "When nobody claims"): the opener reserves the new main's session id, claims the item for that id under the item's lock, and the main's
// first message names the claim file to import. A failed open returns the item (`open failed`).

/** How long a claim waits for the main opened for it to join: past the opener's wait, with a trust prompt's time. */
export const OPENING_MS = 15 * 60_000;
export interface PoolOpen { key: string; item: Item; id: string; n: number; file: string }
/** The claim for a main not started yet, under its reserved session id; a refusal when the item is no one's to take. */
export function poolOpenPlan(stateDir: string | undefined, itemId: string, now: number, checkReceived?: ClaimInput["checkReceived"]): PoolOpen | { refusal: string } {
	if (!stateDir) return { refusal: "this opener keeps no state folder, so it holds no pool" };
	const found = findItem(stateDir, itemId);
	if (!found) return { refusal: `no pool item ${itemId}` };
	const id = randomUUID(), got = claimItem(stateDir, found.key, itemId, { ...(checkReceived ? { checkReceived } : {}), by: id, now, opening: now + OPENING_MS }); // no `who`: a directed item is its main's to claim, not a new one's (review F009)
	return "refusal" in got ? { refusal: got.refusal } : { key: found.key, item: got.item, id, n: got.n, file: got.file };
}
/** The request with the claim's import as its first step. */
export const poolRequest = (request: string, p: PoolOpen) => `${request}\n\nsb opened you for pool item ${p.item.id}. ${claimedText(p.item, p.n, p.file)}`;
/** The open failed: the item goes back to the pool. */
export const poolOpenFailed = (stateDir: string, p: PoolOpen, now: number) => void returnItem(stateDir, p.key, p.item.id, { n: p.n, now, why: "open failed" });
