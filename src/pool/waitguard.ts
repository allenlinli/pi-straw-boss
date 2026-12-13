import { isRefusal } from '@weihung1017/work-store/rules';
import { parseLinks } from './links.ts';
import { poolKey, poolLinks, readItems, storeBound } from './store.ts';
import { movePhase, untilOf } from './timeblock.ts';
import { itemWaits } from './waits.ts';

type Task = Record<string, unknown>;
const metadata = (t: Task) => t.metadata as Task | undefined;

/** Check the dependency graph at every entry point, including direct edits of a claimed todo. */
export function edgeRefusal(dir: string, key: string, links: readonly string[], item?: string) {
	const targets = links.filter(l => l.startsWith('item:'));
	if (!targets.length) return;
	const items = new Map(readItems(dir, key).map(it => [`item:${it.id}`, it]));
	const unknown = targets.filter(t => !items.has(t));
	if (unknown.length) {
		const resolve = poolLinks(dir, key);
		if (unknown.some(t => !resolve(t))) return 'after or item: link names no item of this project';
	}
	if (!item) return;
	const seen = new Set<string>();
	while (targets.length) {
		const link = targets.pop()!;
		if (link === `item:${item}`) return 'a pool item cannot wait on itself, even through other items';
		if (seen.has(link)) continue;
		seen.add(link);
		const dep = items.get(link);
		if (dep) for (const edge of itemWaits(dep)) if (edge.startsWith('item:')) targets.push(edge);
	}
}

export function changedWaitRefusal(dir: string, mark: { key: string; item: string }, before: Task | undefined, after: Task) {
	const value = metadata(after)?.waitsOn;
	if (!before || value === metadata(before)?.waitsOn || after.status === 'completed') return;
	const parsed = parseLinks(value);
	if (parsed && parsed !== 'invalid') return edgeRefusal(dir, mark.key, parsed.links, mark.item);
}

/** Check before the ledger tombstones the batch, and again when ingesting a move file. */
export function moveWaitRefusal(dir: string, project: string, tasks: readonly Task[], now: number, until?: number) {
	const links: string[] = [], binding = storeBound(project);
	for (const task of tasks) {
		const m = metadata(task), parsed = parseLinks(m?.waitsOn), at = untilOf(m?.until);
		if (parsed && parsed !== 'invalid') links.push(...parsed.links);
		const to = movePhase(at !== undefined && (until === undefined || at > until) ? at : until, now, binding);
		if (isRefusal(to)) return `sb: ${to.reason}`;
	}
	if (links.length) return edgeRefusal(dir, poolKey(project).key, links);
}
