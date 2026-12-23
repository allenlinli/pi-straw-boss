import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startedLater } from "../startof.ts";
import { archiveDir } from "../train/archive.ts";
import { takeLock, type Taken } from "./trainlock.ts";

// The lock of the archive of finished trains (docs/specs/2026-12-23-train-archive.md): a server holds it while it moves trains in (trainarchive.ts), and `train archive --off` while it puts them all back and empties the archive (archivecli.ts). Each of the
// two removes a copy because the other copy is whole, so they are never under way at once. The lock of a process that is gone is taken over (trainlock.ts). It lies in the archive under a name no project can have.

const POLL_MS = 100;
let own: string | undefined;
/** Takes the lock, or says who holds it once `waitMs` have passed. */
export async function lockArchive(stateDir: string, waitMs = 0): Promise<Taken> {
	own ??= await startedLater(process.pid);
	const take = () => takeLock(join(archiveDir(stateDir), "lock~"), "archive", { train: "archive", step: 0, ...(own ? { started: own } : {}) });
	let taken = take();
	for (let left = waitMs; !taken.ok && left > 0; left -= POLL_MS) (await sleep(POLL_MS), taken = take());
	return taken;
}
