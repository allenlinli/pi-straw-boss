import type { Item } from './rule.ts';

type Task = Record<string, unknown>;
const blockers = (t: Task): unknown[] => Array.isArray(t.blockedBy) ? t.blockedBy : [];

/** A later update can add a higher-numbered blocker. Check the entire graph before posting its first item.
 * Post blockers first to get their item ids, but report the original tasks in todo id order. */
export function postBatch(tasks: readonly Task[], post: (task: Task, after: string[]) => Item): Item[] {
	const batch = [...tasks].sort((a, b) => Number(a.id) - Number(b.id));
	const remaining = new Set(batch.map(t => t.id)), order: Task[] = [];
	if (remaining.size !== batch.length) throw new Error('a move cannot contain duplicate todo ids');
	while (remaining.size) {
		const before = remaining.size;
		for (const task of batch) {
			if (!remaining.has(task.id) || blockers(task).some(d => remaining.has(d))) continue;
			order.push(task);
			remaining.delete(task.id);
		}
		if (before === remaining.size) throw new Error('a move cannot contain an item dependency cycle');
	}
	const items = new Map<unknown, Item>();
	for (const task of order) {
		const after = blockers(task).flatMap(d => items.has(d) ? [items.get(d)!.id] : []);
		items.set(task.id, post(task, after));
	}
	return batch.map(t => items.get(t.id)!);
}
