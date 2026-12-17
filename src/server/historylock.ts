import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withTopicLock } from "../topic.ts";
import type { Slot } from "./record.ts";

// All Herdr servers sharing this state folder publish references under the same process lock. Never hold it across
// an await: the inventory and the live listing can take time, and the listing itself can cause another run report.
const marker = (slot: Slot) => join(slot.stateDir, "tower-expiry");

/** Invalidate any inventory BEFORE changing a reference, even if the writer crashes halfway through. */
export function changeHistory<T>(slot: Slot, change: () => T): T {
	const path = marker(slot);
	return withTopicLock(path, () => {
		rmSync(path, { force: true });
		return change();
	});
}

/** Called inside changeHistory, before releasing the lock that retired the records. Only this call knows the
 * nonce; a later write or prune invalidates it. A leftover marker after a crash never schedules a deletion. */
export function fenceExpiry(slot: Slot) {
	const path = marker(slot), nonce = randomUUID();
	writeFileSync(path, nonce, { flag: "wx", mode: 0o600 });
	return (unlink: () => void) => withTopicLock(path, () => {
		if (readFileSync(path, "utf8") === nonce) unlink();
	});
}
