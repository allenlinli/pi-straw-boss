type Task = Record<string, unknown>;
const blockers = (t: Task): unknown[] => Array.isArray(t.blockedBy) ? t.blockedBy : [];

/** Plan the whole batch before any write. A later update can add a higher-numbered blocker:
 * write blockers first, but keep the journal and tool result in todo id order. */
export function planBatch(tasks: readonly Task[]) {
	const batch = [...tasks].sort((a, b) => Number(a.id) - Number(b.id));
	const index = new Map(batch.map((t, i) => [t.id, i]));
	if (index.size !== batch.length) throw new Error('a move cannot contain duplicate todo ids');
	const after = batch.map(t => blockers(t).flatMap(d => index.has(d) ? [index.get(d)!] : []));
	const remaining = new Set(index.values()), order: number[] = [];
	while (remaining.size) {
		const before = remaining.size;
		for (const i of remaining) {
			if (after[i].some(d => remaining.has(d))) continue;
			order.push(i);
			remaining.delete(i);
		}
		if (before === remaining.size) throw new Error('a move cannot contain an item dependency cycle');
	}
	return { batch, after, order };
}
