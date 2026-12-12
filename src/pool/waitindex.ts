import {untilOf,timeBlocked} from './timeblock.ts';
import { parseLinks, waitLinks } from './links.ts';
import { poolMark } from './waits.ts';

interface TodoKey { id: number; uid?: string }
export interface WaitIndex { waits?: (TodoKey & { links: string[]; until?:number; inferred?: true; ticketSince?: Record<string, number> })[]; closed?: TodoKey[] }
/** Keep only dates of ticket tokens still present. A refresh or reload must not move the start of a wait. */
function ticketTimes(links: readonly string[], entries?: Record<string, number>, now?: number) {
	const ticketSince: Record<string, number> = {};
	for (const link of links) if (link.startsWith('ticket:')) {
		const at = entries?.[link];
		if (at !== undefined && Number.isSafeInteger(at)) ticketSince[link] = at;
		else if (now !== undefined) ticketSince[link] = now;
	}
	return Object.keys(ticketSince).length ? { ticketSince } : {};
}
const keyOf = (x: { id?: unknown; uid?: unknown } | null): TodoKey | undefined => x && typeof x.id === 'number' && Number.isSafeInteger(x.id) && x.id > 0 ? { id: x.id, ...(typeof x.uid === 'string' && /^t_[a-z2-7]{10}$/.test(x.uid) && { uid: x.uid }) } : undefined;
const ident = (t: TodoKey) => `${t.id}:${t.uid ?? ''}`;
export function readWaitIndex(raw: Record<string, unknown>): WaitIndex {
	const closed = Array.isArray(raw.closed) ? raw.closed.slice(0, 64).flatMap(x => keyOf(x) ?? []) : [];
	const waits = Array.isArray(raw.waits) ? raw.waits.flatMap(x => {
		const key = keyOf(x), parsed = key && Array.isArray(x.links) && x.links.every((l: unknown) => typeof l === 'string' && !/\s/.test(l)) && parseLinks(x.links.join(' '));
		const until=Number.isSafeInteger(x?.until) && Math.abs(x.until)<=8.64e15 ? x.until as number : undefined;
		if(key && until!==undefined && Array.isArray(x.links) && x.links.length===0)return [{...key,until,links:[]}];
		return key && parsed && parsed !== 'invalid' ? [{ ...key, ...parsed, ...ticketTimes(parsed.links, x.ticketSince), ...(until!==undefined && {until}), ...(x.inferred === true && { inferred: true as const }) }] : [];
	}) : [];
	return { ...(closed.length && { closed }), ...(waits.length && { waits }) };
}
/** Ledger snapshots carry no completion timestamps. Keep newly observed closures first, preserving the file's order across reload. On first sight of a whole list, ties go to newer ids. */
export function waitIndexer(prior: TodoKey[] = [], priorWaits:WaitIndex['waits']=[]) {
	let times = new Map(priorWaits.map(w => [ident(w), w]));
	let seen: Set<string> | undefined;
	return (snapshot: unknown,now=Date.now()): WaitIndex => {
		const raw = (snapshot as { tasks?: unknown } | undefined)?.tasks;
		const ended = new Map<string, TodoKey>(), waits: NonNullable<WaitIndex['waits']> = [];
		const recent = new Map(prior.map(t => [ident(t), t]));
		for (const x of Array.isArray(raw) ? raw : []) {
			const key = keyOf(x); if (!key) continue;
			// Deleting a pool copy returns it unless we already recorded completion. A move always closes only the number.
			if (x.status === 'deleted' && (x.moved || (poolMark(x) && !recent.has(ident(key))))) {
				// Preserve the local closure's place when repairing an old move proof.
				const local = { id: key.id };
				ended.set(ident(local), local);
				if (recent.has(ident(key))) recent.set(ident(key), local);
			} else if (x.status === 'completed' || x.status === 'deleted') ended.set(ident(key), key);
			else if (x.status === 'pending' || x.status === 'in_progress') {
				const list = waitLinks(x.metadata?.waitsOn), at = untilOf(x.metadata?.until), old = times.get(ident(key));
				const timed = at !== undefined && (timeBlocked(at, now) || old?.until === at);
				if (list || timed) waits.push({ ...key, links: [], ...list, ...ticketTimes(list?.links ?? [], old?.ticketSince, now), ...(timed && { until: at }) });
			}
		}
		const newest = [...ended.values()].reverse(), order = new Map<string, TodoKey>();
		for (const x of [...newest.filter(t => seen && !seen.has(ident(t))), ...recent.values(), ...newest]) if (ended.has(ident(x))) order.set(ident(x), x);
		times = new Map(waits.map(w => [ident(w), w])); seen = new Set(ended.keys()); prior = [...order.values()].slice(0, 64);
		return { ...(waits.length && { waits }), ...(prior.length && { closed: prior }) };
	};
}
