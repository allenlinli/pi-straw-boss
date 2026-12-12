import type { LinkState } from '@weihung1017/work-store/rules';
import type { Item, Links, PoolTask } from './rule.ts';
import { parseLinks } from './links.ts';
import { untilOf } from './timeblock.ts';

/** The record's ordered list, including reached links. Legacy pool files kept only `after`. */
export function itemWaits(it: Pick<Item, 'waitsOn' | 'after' | 'links'>): string[] {
	return it.waitsOn ?? [...(it.after ?? []).map(id => `item:${id}`), ...(it.links ?? [])];
}

/** `after` and `links` remain projections for old readers, never a second source of truth. */
export function waitFields(waitsOn: string[], reached?: Item['reached']) {
	const after = waitsOn.filter(l => l.startsWith('item:')).map(l => l.slice(5));
	const links = waitsOn.filter(l => !l.startsWith('item:') && reached?.[l]?.state !== 'landed');
	return { waitsOn, after: after.length ? after : undefined, links: links.length ? links : undefined };
}

/** As in work-store blocks(): a live source (including a reopened item) beats a saved observation. */
export function waitStates(it: Item, resolve: Links): { link: string; state: LinkState }[] {
	return itemWaits(it).map(link => ({ link, state: resolve(link) ?? it.reached?.[link]?.state ?? 'open' }));
}

/** Only typed ledger waits and valid deadlines belong to the store. Preserve prose and old unparseable metadata verbatim. */
export function taskWaits(task: PoolTask) {
	const parsed = parseLinks(task.metadata?.waitsOn), until = untilOf(task.metadata?.until);
	const waitsOn = parsed && parsed !== 'invalid' ? parsed.links : undefined;
	if (!waitsOn && until === undefined) return { task, waitsOn, until };
	const metadata = { ...task.metadata };
	if (waitsOn) delete metadata.waitsOn;
	if (until !== undefined) delete metadata.until;
	return { task: { ...task, metadata }, waitsOn, until };
}

/** Claim moves use the ledger's string form. A free-text wait on the task stays the holder's own reminder. */
export function claimMetadata(it: Item) {
	const links = itemWaits(it);
	return { ...(links.length && { waitsOn: links.join(' ') }), ...(it.until !== undefined && { until: new Date(it.until).toISOString() }), ...it.task.metadata };
}

/** Omission in the holder's latest complete snapshot is a clear, not an instruction to resurrect its claim-time waits. */
export function copyWaits(it: Item, task: PoolTask) {
	const copy = taskWaits(task);
	const links = copy.waitsOn ?? (task.metadata?.waitsOn && task.metadata.waitsOn === it.task.metadata?.waitsOn ? itemWaits(it) : []);
	return { ...waitFields(links, it.reached), until: copy.until, task: copy.task };
}
