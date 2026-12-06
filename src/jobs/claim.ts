import { isJobClaim } from "../pool/rule.ts";
import { findItem, finishItem, readItems, readPools, removeItem } from "../pool/store.ts";
import type { RunRecord } from "./ledger.ts";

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

/**
 * The fallback the pool watch no longer gives a job's claim (it leaves `script:job-<id8>` claims to their runner): a claim whose run record is gone, or whose run has ended (done, refused), is finished
 * at the runner's look, so its points stop counting even when neither job exec nor the runner's end got to it (a record purged, a state folder restored). The number finished.
 */
export function endStrayClaims(stateDir: string, runs: readonly Pick<RunRecord, "id" | "kind" | "state">[], now: number, fail: (error: string) => void): number {
	let n = 0;
	for (const pool of readPools(stateDir)) {
		for (const it of readItems(stateDir, pool.key)) {
			if (it.state !== "claimed" || !it.claim || !isJobClaim(it.claim.by)) continue;
			const id8 = it.claim.by.slice("script:job-".length), run = runs.find((r) => r.kind === "job" && r.id.startsWith(id8));
			if (run && run.state !== "done" && run.state !== "refused") continue;
			try { if (finishItem(stateDir, pool.key, it.id, { n: it.claim.n, now })) n++; } catch (error) { fail((error as Error).message); }
		}
	}
	return n;
}
