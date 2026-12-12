import { todosOf, UID } from "../items.ts";
import type { Kit } from "../state.ts";
import { snapshotOfBranch } from "../todo.ts";
import { isSnapshotV1 } from "../todo/replay.ts";
import { openTodoReport } from "../wrapledger.ts";
import { timeBlocked, untilOf } from "./timeblock.ts";
import { timedMoveHint } from "./timehint.ts";

/** A long wait still belongs to the session until it moves. Never advise deleting it to wrap. */
export async function openAtWrap(kit: Kit, session: string, cwd: string): Promise<string[]> {
	const branch = kit.s.branch(), snapshot = snapshotOfBranch(branch), now = kit.cfg.now();
	// A ledger can outgrow the board preview. Read every open row, even after hundreds of tombstones.
	const open = isSnapshotV1(snapshot)
		? snapshot.tasks.filter(t => t.status === "pending" || t.status === "in_progress").map(t => ({
			id: t.id, uid: typeof t.uid === "string" && UID.test(t.uid) ? t.uid : undefined,
			until: untilOf((t.metadata as { until?: unknown } | undefined)?.until),
		}))
		: (todosOf(snapshot) ?? []).filter(t => t.status !== "completed").map(t => ({ id: t.id, uid: t.uid, until: untilOf(t.until) }));
	if (!open.length) return [];
	const ledger = await openTodoReport(kit.pi.events, session, open);
	const labels = open.map(t => `#${t.id}${timeBlocked(t.until, now) ? ` (blocked until ${new Date(t.until!).toISOString()})` : ""}`);
	const other = open.filter(t => !timeBlocked(t.until, now)), timed = other.length !== open.length;
	const advice: string[] = [];
	if (other.length) {
		const which = timed ? `${other.map(t => `#${t.id}`).join(", ")} only` : "each";
		advice.push(`complete or delete ${which} (a task you reported blocked to its owner: delete it)`);
	}
	if (timed) {
		advice.push("keep each timed wait until it moves or its time arrives");
		const hint = await timedMoveHint(kit, cwd, branch, now);
		if (hint) advice.push(hint);
	}
	if (ledger) advice.push(ledger);
	return [`open todos ${labels.join(", ")}: ${advice.join("; ")}`];
}
