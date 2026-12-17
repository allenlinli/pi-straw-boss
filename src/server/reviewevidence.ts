import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { artifacts, launchScripts } from "../netdata.ts";
import type { Address } from "../transfer/board-record.ts";
import type { ReviewThread } from "../review/progress.ts";
import { childEnded, tieChild, type Tie } from "./childtie.ts";

/** A board transfer can place the reviewer under a different parent from the worker. A script alone can precede a failed spawn.
 * A run that never reached thread-member may still have recorded activity or an exit before the server restarted. */
export function recordedReviewer(sessionsDir: string, thread: ReviewThread, source?: Address): Tie | undefined {
	const launch = thread.gate.launch;
	if (!thread.seen.worker || thread.seen.reviewer || !launch || launch.state === "vacant") return;
	const art = source ? artifacts(source.file) : dirname(dirname(thread.seen.worker)), parent = source?.id ?? thread.owner;
	for (const entry of launchScripts(art)) {
		if (!entry.id || !entry.session || entry.script !== `${thread.reviewer}-${entry.id}.sh` || !/^[A-Za-z0-9_.:@-]{1,128}$/.test(entry.id)) continue;
		if (launch.child && entry.id !== launch.child) continue;
		if (!launch.child && launch.state === "claimed") {
			const written = statSync(join(art, "subagent-scripts", entry.script), { throwIfNoEntry: false });
			if (!written || written.mtimeMs < launch.at) continue;
		}
		const activityFile = join(art, "subagent-activity", `${entry.id}.json`);
		if (!existsSync(activityFile)) continue;
		const result = tieChild(sessionsDir, { child: entry.id, session: entry.session, activityFile });
		if ("tie" in result && result.tie.name === thread.reviewer && result.tie.parent === parent) return result.tie;
		if ("error" in result && result.error === "that child is done" && childEnded(activityFile)) return { parent, name: thread.reviewer, child: entry.id, activityFile };
	}
}
