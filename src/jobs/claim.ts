import { findItem, finishItem, removeItem } from "../pool/store.ts";

// A link job's pool claim ends once (docs/specs/2026-12-06-straw-link-later.md §1): `job exec` finishes it right after writing exit.json, and the runner's end finishes it again only when that did not
// happen (the process died first). A claim already finished is left as it is. An item that went back to the pool open with the job's own uid (it must not be offered as work) is removed.

export function endClaim(stateDir: string, claim: { key: string; item: string; n: number; uid?: string }, now: number, sha: string | undefined, fail: (error: string) => void): void {
	try {
		if (finishItem(stateDir, claim.key, claim.item, { n: claim.n, now, ...(sha ? { sha } : {}) })) return;
		const it = findItem(stateDir, claim.item)?.item;
		if (it?.state === "open" && claim.uid !== undefined && it.task.uid === claim.uid) removeItem(stateDir, claim.key, claim.item);
	} catch (error) {
		fail((error as Error).message);
	}
}
