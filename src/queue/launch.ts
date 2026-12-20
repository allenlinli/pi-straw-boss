import { type CapTask, DEFAULT_POINTS, nameKey } from "../capacity.ts";
import { orderKey, type Tier } from "../priority.ts";

/** A dependent lends its tier to each unfinished prerequisite, including through todos with no launch. */
export function launchGraph(tasks: readonly CapTask[]) {
	const open = tasks.filter(t => t.status !== "completed"), byId = new Map(open.map(t => [t.id, t]));
	const needsOf = (id: number) => (byId.get(id)?.blockedBy ?? []).filter(p => byId.has(p));
	const { ranks } = orderKey(open.map(t => ({ id: String(t.id), queuedAt: 0, ...(t.tier && { tier: t.tier }) })), open.flatMap(t => needsOf(t.id).map(p => [String(t.id), String(p)] as const)));
	const tierOf = (id: number) => ranks.get(String(id))?.tier ?? "normal";
	const blockers = (id: number) => needsOf(id).filter(n => n !== id).sort((a, b) => a - b);
	return { open, byId, needsOf, tierOf, blockers };
}

export interface Launch { tier: Tier; points: number; todo?: number; uid?: string; needs: number[]; blockers: number[] }
/** Resolve item before owner. Store up to 50 transitive prerequisites on the ticket; the refusal lists direct blockers. */
export function launchOf(tasks: readonly CapTask[], name: unknown, uid: string | undefined): Launch {
	const { open, needsOf, tierOf, blockers } = launchGraph(tasks);
	const mine = open.filter(t => typeof name === "string" && t.owner !== undefined && nameKey(t.owner) === nameKey(name));
	const todo = (uid ? open.find(t => t.uid === uid) : undefined) ?? mine.find(t => t.status === "in_progress") ?? mine[0];
	if (!todo) return { tier: "normal", points: DEFAULT_POINTS, needs: [], blockers: [] };
	const needs = new Set<number>(), stack = needsOf(todo.id);
	while (stack.length && needs.size < 50) {
		const n = stack.pop()!;
		if (n !== todo.id && !needs.has(n)) { needs.add(n); stack.push(...needsOf(n)); }
	}
	return { tier: tierOf(todo.id), points: todo.points ?? DEFAULT_POINTS, todo: todo.id, ...(todo.uid && { uid: todo.uid }), needs: [...needs], blockers: blockers(todo.id) };
}
