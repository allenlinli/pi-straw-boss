import type { Todo } from "../items.ts";

// pi-todo-ledger stores placements, not a permutation of the journal. Only display readers
// use this projection: a train, a launch and a worker binding still read physical records.
export const hasPosition = (t: Todo) => typeof t?.id === "number" && typeof t.subject === "string" && (t.status === "pending" || t.status === "in_progress") && Number.isFinite(t.order);
const rank = (t: Todo) => Number.isFinite(t.order) ? t.order! : Infinity;
const saved = (a: Todo, b: Todo) => rank(a) - rank(b) || a.id - b.id;

/** No placement means each caller keeps its original ordering. Otherwise visit prerequisites
 * in saved order, emitting on return. Mark on entry so even historical cycles terminate. */
export function orderedOpen(list: readonly Todo[]): Todo[] | undefined {
	if (list[0]?.orderedPage) return list.filter(t => t.status !== "completed");
	if (!list.some(hasPosition)) return;
	const open = list.filter(t => t.status !== "completed").sort(saved);
	const byId = new Map(open.map(t => [t.id, t])), seen = new Set<Todo>(), out: Todo[] = [];
	const stack: { task: Todo; emit: boolean }[] = [];
	for (const root of open) {
		stack.push({ task: root, emit: false });
		while (stack.length) {
			const { task, emit } = stack.pop()!;
			if (emit) { out.push(task); continue; }
			if (seen.has(task)) continue;
			seen.add(task);
			stack.push({ task, emit: true });
			const needs = (task.blockedBy ?? []).map(id => byId.get(id)).filter((t): t is Todo => !!t && !seen.has(t));
			for (const p of needs.sort(saved).reverse()) stack.push({ task: p, emit: false });
		}
	}
	return out;
}

/** The headline can name active work anywhere in the list. A wait is neither a suggestion nor completion, and `all` holds the todos handed over, which block until they land. */
export function headline(open: readonly Todo[], at: number, all: readonly Todo[] = open): string {
	const doing = open.find(t => t.status === "in_progress");
	if (doing) return doing.activeForm || doing.subject;
	const ids = new Set([...open, ...all.filter(t => t.riding)].map(t => t.id));
	const next = open.find(t => !t.waitsOn && !(t.until && Date.parse(t.until) > at) && !t.blockedBy?.some(id => ids.has(id)));
	return next ? `next ${next.subject}` : "waiting";
}

/** History is an array, so its first row carries the full counts and marks the array as
 * already ordered. Never sort the prefix again: the task that pulled its prerequisites
 * forward (or the only saved position) may be outside those 200 rows. */
export function orderedView(list: Todo[], target: "board" | "history"): Todo[] {
	const open = orderedOpen(list);
	if (!open) return list;
	const page = [...open, ...list.filter(t => t.status === "completed")];
	page[0] = { ...page[0]!, orderedPage: { done: list.length - open.length, total: list.length } };
	if (target === "board") return page;
	return page.slice(0, 200).map(t => t.blockedBy ? { ...t, blockedBy: t.blockedBy.slice(0, 50) } : t);
}
