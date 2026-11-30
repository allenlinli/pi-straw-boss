import { isObject, type Json } from "./spec.ts";

// A main's `todo move` batch under the train rules (pi-todo-ledger 0.12.0; MOVE-F005, docs/specs/2026-11-30-boss-fork.md, The train guard on a move). Pure: the ledger's change comes in, the refusal lines go out.

const ids = (value: unknown): number[] => (Array.isArray(value) ? value.filter((d): d is number => Number.isInteger(d)) : []);
const live = (t: Json) => t.status !== "deleted";
const isTrain = (t: Json) => isObject(t.metadata) && t.metadata.sb !== undefined;

/**
 * What the train holds in a move batch, judged on the whole batch before anything moves: a todo that carries `metadata.sb` (only an integrator imports one, and the source cannot see where the batch goes), a todo that
 * waits on one, and a todo one waits on, even when `dropBlockers` would cut the edge. Each is named with its reason, and a last line says nothing moved; none when the batch holds nothing of the train.
 */
export function heldInMove(change: { params: Record<string, unknown>; before: readonly unknown[]; after: readonly unknown[] }): string[] {
	const tasks = change.before.filter((t): t is Json => isObject(t) && Number.isInteger(t.id));
	const trains = tasks.filter((t) => live(t) && isTrain(t));
	// The batch: the ids the call names, and any task the ledger would take that the call did not name (a tombstone in `after` that `before` had live).
	const batch = new Set(ids(change.params.ids));
	for (const t of change.after) if (isObject(t) && t.status === "deleted" && tasks.some((b) => b.id === t.id && live(b))) batch.add(t.id as number);
	const lines: string[] = [], held: number[] = [];
	for (const t of tasks.filter((x) => live(x) && batch.has(x.id as number)).sort((a, b) => (a.id as number) - (b.id as number))) {
		const id = t.id as number;
		const why = [
			...(isTrain(t) ? [`sb: todo #${id} is a train todo (metadata.sb): it stays with the integrator that holds it`] : []),
			...trains.filter((s) => ids(t.blockedBy).includes(s.id as number)).map((s) => `sb: todo #${id} waits on train todo #${String(s.id)}: it stays with the train todo it waits on`),
			...trains.filter((s) => ids(s.blockedBy).includes(id)).map((s) => `sb: todo #${id} blocks train todo #${String(s.id)}: it stays with the train todo that waits on it`),
		];
		if (why.length) (lines.push(...why), held.push(id));
	}
	// A train todo the batch would change otherwise (an edge the ledger drops that the rules above did not name): kept whole too.
	const was = new Map(tasks.map((t) => [t.id as number, JSON.stringify(t)] as const));
	const changed = change.after.find((t): t is Json => isObject(t) && isTrain(t) && live(t) && was.get(t.id as number) !== JSON.stringify(t));
	if (!lines.length && changed) lines.push(`sb: todo #${String(changed.id)} is a train todo (metadata.sb): this move would change its edges, and it stays as it is`);
	return lines.length ? [...lines, `sb: nothing moved; move the others without ${held.length ? held.map((id) => `#${id}`).join(", ") : "changing it"}`] : [];
}
