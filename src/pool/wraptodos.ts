import { todosOf } from "../items.ts";
import type { Kit } from "../state.ts";
import { snapshotOfBranch } from "../todo.ts";
import { isSnapshotV1 } from "../todo/replay.ts";
import { openTodoReport } from "../wrapledger.ts";
import { timeBlocked, untilOf } from "./timeblock.ts";
import { farWait, timedMoveHint } from "./timehint.ts";

/** A long wait still belongs to the session until it moves. Never advise deleting it to wrap. */
export async function openAtWrap(kit: Kit, session: string, cwd: string): Promise<string[]> {
	const branch = kit.s.branch(), snapshot = snapshotOfBranch(branch), now = kit.cfg.now();
	const open = (todosOf(snapshot) ?? []).filter(t => t.status !== "completed");
	// The board preview stops after 200 rows, including tombstones. Do not lose a far wait beyond it.
	if (isSnapshotV1(snapshot)) for (const task of snapshot.tasks.slice(200)) {
		const [t] = todosOf({ tasks: [task], nextId: snapshot.nextId }) ?? [];
		if (t && t.status !== "completed" && farWait(untilOf(t.until), now)) open.push(t);
	}
	if (!open.length) return [];
	const ledger = await openTodoReport(kit.pi.events, session, open);
	const labels = open.map(t => `#${t.id}${timeBlocked(untilOf(t.until), now) ? ` (blocked until ${t.until})` : ""}`);
	let advice = "complete or delete each (a task you reported blocked to its owner: delete it)";
	if (open.some(t => timeBlocked(untilOf(t.until), now))) {
		const hint = await timedMoveHint(kit, cwd, branch, now);
		advice = ["finish the other work and keep any waits you cannot move", hint].filter(Boolean).join(". ");
	}
	return [`open todos ${labels.join(", ")}: ${advice}${ledger ? `; ${ledger}` : ""}`];
}
