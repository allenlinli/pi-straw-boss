import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { ENTRY, type Kit } from "../state.ts";
import { deltaFields } from "../todo/fields.ts";
import { ledgerOfBranch, type Snapshot } from "../todo/replay.ts";
import type { Task } from "./backlogstore.ts";

export const open = (t: Task) => t.status === "pending" || t.status === "in_progress";
interface MoveIdentity { moveId: string; from: string; to: string }
const moved = (t: Task) => t.moved as (MoveIdentity & { status: string }) | undefined;
const identity = ({ moveId, from, to }: MoveIdentity) => ({ moveId, from, to });

// Unlike the revocable `wrapped` close permission, this fact survives later turns.
function reported(branch: readonly unknown[], move: MoveIdentity) {
	return branch.some(raw => {
		const entry = raw as { type?: string; customType?: string; data?: { reportedSave?: unknown } } | undefined;
		return entry?.type === "custom" && entry.customType === ENTRY &&
			isDeepStrictEqual(entry.data?.reportedSave, move);
	});
}

/** An explicit save and a legacy pause have separate retry namespaces. A legacy preview cannot
 * turn a saved batch of ready work into a waiting-only move. */
export function source(snapshot: Snapshot, session: string, prefix: string, branch: readonly unknown[]) {
	const { tasks } = snapshot;
	const prior = tasks.some(open) ? undefined : tasks.map(moved).findLast(m => m?.from === session && m.to.startsWith("backlog-"));
	if (!prior || !prior.to.startsWith(prefix) || (prefix === "backlog-" && prior.to.startsWith("backlog-save-"))) return { tasks, prior: undefined };
	if (prefix === "backlog-save-" && reported(branch, identity(prior))) return { tasks, prior: undefined };
	return { prior, tasks: tasks.map(t => {
		if (moved(t)?.moveId !== prior.moveId) return t;
		const { moved: _m, ...rest } = t;
		return { ...rest, status: moved(t)!.status };
	}) };
}

interface MoveRequest {
	v: 1; sessionId: string; ids: number[]; to: string; expected: Task[];
	out?: Promise<{ ok: true; movePath: string } | { ok: false; refusal: string }>;
}

/** Ledger owns the write, including re-publishing a lost move file on retry. Verify the entire
 * branch (including unselected tasks), one common move id and the published batch, in id order. */
export async function moveBacklog({ pi, s }: Kit, snapshot: Snapshot, tasks: Task[], session: string, to: string) {
	const batch = tasks.filter(open).sort((a, b) => a.id - b.id), ids = batch.map(t => t.id);
	const req: MoveRequest = { v: 1, sessionId: session, expected: snapshot.tasks, ids, to };
	pi.events.emit("todo:move", req);
	const result = await req.out;
	if (!result?.ok || !result.movePath) throw new Error(`ledger move not confirmed: ${result && !result.ok ? result.refusal : "no receipt"}`);
	const after = structuredClone(ledgerOfBranch(s.branch())), first = after?.tasks.find(t => t.id === ids[0]);
	const move = first && moved(first), selected = new Set(ids);
	if (!after || !move || !deltaFields(first!) || move.from !== session || move.to !== to ||
		!isDeepStrictEqual(after, { ...snapshot, tasks: tasks.map(t => selected.has(t.id) ? { ...t, status: "deleted", moved: { ...move, status: t.status } } : t) }) ||
		after.tasks.some(t => !selected.has(t.id) && moved(t)?.moveId === move.moveId) ||
		(snapshot.tasks.some(t => selected.has(t.id) && t.moved) && !isDeepStrictEqual(after, snapshot))) {
		throw new Error("ledger did not confirm the exact backlog move; inspect the source before retrying");
	}
	let file: unknown;
	try { file = JSON.parse(readFileSync(result.movePath, "utf8")); } catch { /* missing or torn */ }
	const expected = { kind: "todo/move-v1", moveId: move.moveId, from: session, to, tasks: batch };
	// Newer Ledger keeps source positions on tombstones only. Compare whole formats, never strip fields from the receipt.
	if (!isDeepStrictEqual(file, expected) && !isDeepStrictEqual(file, { ...expected, tasks: batch.map(({ order: _order, ...task }) => task) })) {
		throw new Error("ledger move receipt missing or changed");
	}
	return { after, reportedSave: identity(move) };
}
