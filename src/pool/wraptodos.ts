import { todosOf, UID } from "../items.ts";
import type { Kit } from "../state.ts";
import { snapshotOfBranch } from "../todo.ts";
import { isSnapshotV1 } from "../todo/replay.ts";
import { openTodoReport } from "../wrapledger.ts";
import { timeBlocked, untilOf } from "./timeblock.ts";
import { holdsFor } from "./lineage.ts";
import { poolEnabled, poolKey, readItem } from "./store.ts";
import { farWait, timedMoves } from "./timehint.ts";
import { poolMark, type PoolMark } from "./waits.ts";

/** A stale copy must not suggest returning a newer claim on the same item. */
function claimAdvice(kit: Kit, cwd: string, mark: PoolMark) {
	const { guiDir } = kit;
	if (poolEnabled(guiDir) && poolKey(cwd).key === mark.key) {
		const item = readItem(guiDir, mark.key, mark.item);
		if (item?.state === "claimed" && item.claim?.n === mark.claim && holdsFor(guiDir, item.claim.by, kit.me())) {
			return `to give back this timed claim, use pool ${JSON.stringify({ action: "return", item: mark.item, why: "waiting until the deadline" })}, then remove the returned copy`;
		}
	}
	return "a pool copy cannot move back to the pool; check its current claim in the original project";
}

/** A long wait still belongs to the session until it moves. Never advise deleting it to wrap. */
export async function openAtWrap(kit: Kit, session: string, cwd: string): Promise<string[]> {
	const branch = kit.s.branch(), snapshot = snapshotOfBranch(branch), now = kit.cfg.now();
	// A ledger can outgrow the board preview. Read every open row, even after hundreds of tombstones.
	const tasks = isSnapshotV1(snapshot) ? snapshot.tasks : undefined;
	const open = tasks
		? tasks.filter(t => t.status === "pending" || t.status === "in_progress").map(t => ({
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
		const { reasons, hint, selected } = await timedMoves(kit, cwd, tasks ?? [], now, "wrap");
		const marks = new Map(tasks?.map(t => [t.id, poolMark(t)]));
		const keep: string[] = [];
		for (const t of open) if (timeBlocked(t.until, now)) {
			const mark = marks.get(t.id);
			if (mark) advice.push(`#${t.id}: ${claimAdvice(kit, cwd, mark)}`);
			else if (!farWait(t.until, now) || selected?.has(t.id)) keep.push(`#${t.id}`);
			else advice.push(`#${t.id}: ${reasons.get(t.id) ?? "no pool move available; check the ledger and pool settings"}`);
		}
		if (keep.length === open.length - other.length) advice.push("keep each timed wait until it moves or its time arrives");
		else if (keep.length) advice.push(`keep ${keep.join(", ")} until moved or due`);
		if (hint) advice.push(hint);
	}
	if (ledger) advice.push(ledger);
	return [`open todos ${labels.join(", ")}: ${advice.join("; ")}`];
}
