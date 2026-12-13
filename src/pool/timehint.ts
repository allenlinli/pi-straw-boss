import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { boundRuns, childLine } from "../fork.ts";
import { liveFacts } from "../forkmain.ts";
import type { Kit } from "../state.ts";
import { ledgerOfBranch, type Snapshot } from "../todo/replay.ts";
import type { PendingMoves } from "./movejournal.ts";
import { poolEnabled } from "./store.ts";
import { untilOf } from "./timeblock.ts";
import { moveWaitRefusal } from "./waitguard.ts";
import { poolMark } from "./waits.ts";

type Task = Snapshot["tasks"][number];
const metadata = (t: Task) => t.metadata as Record<string, unknown> | undefined;
const farWait = (at: number | undefined, now: number) => at !== undefined && at - now > 30 * 60_000;

/** A move may not cut even a settled edge. Keep every connected group with a noncandidate on the list. */
function wholeGroups(tasks: Task[], candidates: Task[]) {
	const ids = new Set(candidates.map(t => t.id)), edges = new Map<number, number[]>();
	const add = (a: number, b: number) => {
		const list = edges.get(a);
		if (list) list.push(b); else edges.set(a, [b]);
	};
	for (const t of tasks) if (t.status !== "deleted" && Array.isArray(t.blockedBy)) {
		for (const dep of t.blockedBy) { add(t.id, dep); add(dep, t.id); }
	}
	const keep = [...edges.keys()].filter(id => !ids.has(id));
	for (const id of keep) for (const other of edges.get(id)!) if (ids.delete(other)) keep.push(other);
	return [...ids].sort((a, b) => a - b);
}

/** Advice only. Use the ledger, not the display rows in details.partial; the move still goes through every guard. */
export async function timedMoveHint(kit: Kit, cwd: string, branch: readonly unknown[], now: number) {
	const { s, guiDir } = kit;
	if (!s.file || s.isTrain || (!s.trainSettled && s.trainSign) || kit.me() === "pool") return;
	const tasks = ledgerOfBranch(branch)?.tasks ?? [];
	const far = tasks.filter(t => (t.status === "pending" || t.status === "in_progress") && farWait(untilOf(metadata(t)?.until), now)
		&& !poolMark(t) && metadata(t)?.sb === undefined);
	if (!far.length || !poolEnabled(guiDir)) return;
	try {
		const facts = far.some(t => t.owner || boundRuns(t).length) ? await liveFacts(kit) : undefined;
		const free = far.filter(t => !facts || !childLine(t, facts));
		const candidates = moveWaitRefusal(guiDir, cwd, free, now) ? free.filter(t => !moveWaitRefusal(guiDir, cwd, [t], now)) : free;
		const ids = wholeGroups(tasks, candidates);
		if (ids.length) return `sb: More than 30 minutes left. Move these waits to the pool: todo ${JSON.stringify({ action: "move", ids, to: "pool" })}, then pool {"action":"post","move":"<movePath from todo>"}`;
	} catch { /* A failed eligibility read must not turn a successful todo into an error. */ }
}

/** Remember the transfer before looking up advice for waits still on the list. */
export async function poolTodoResult(kit: Kit, cwd: string, event: ToolResultEvent, pending: PendingMoves) {
	const details = event.details as { movePath?: unknown; error?: unknown } | undefined;
	if (event.input?.action === "move" && event.input.to === "pool" && typeof details?.movePath === "string") pending.add(details.movePath);
	if (details?.error) return;
	const hint = await timedMoveHint(kit, cwd, kit.s.branch(), kit.cfg.now());
	if (hint) return { content: [...event.content, { type: "text" as const, text: hint }], structuredContent: event.structuredContent };
}
