import type { LinkState } from '@weihung1017/work-store/rules';
import type { MainCap } from '../capacity.ts';
import type { Item } from '../pool/rule.ts';
import { observeWaits } from '../pool/waitstore.ts';
import { timeBlocked } from '../pool/timeblock.ts';
import { itemWaits } from '../pool/waits.ts';
import type { CarFile } from '../train/cars.ts';
import { waitResolver, type Fact } from './waitresolve.ts';

export interface Waiter {
	session: string; id: number; uid?: string; item?: Item; until?: number; inferred?: true;
	links: string[]; facts: Map<string, Fact>;
	/** The same claim can show up as an item, an imported todo or both during one look. */
	held?: Item; ticketSince?: Record<string, number>; indexedAt?: number;
}

/** A missing entry or aged-out closure is no contrary evidence. A collision or a reopened pool move is. */
function observation(link: string, fact: Fact): LinkState | undefined {
	if (fact.state === 'ambiguous') return 'open';
	if (fact.state === 'open' && !fact.knownOpen && (fact.unknown || link.startsWith('todo:') || link.startsWith('release:'))) return;
	return fact.state;
}

/** Resolve once per source and token. An item uses its own store's ticket binding and its own last observations. */
export async function resolveWaiters(dir: string, caps: readonly MainCap[], items: readonly Item[], cars: readonly CarFile[], now: number) {
	const resolve = waitResolver(dir, caps, items, cars), lookups = new Map<string, Promise<Fact>>();
	const waiters: Waiter[] = caps.flatMap(c => (c.waits ?? []).map(w => ({ ...w, session: c.session, indexedAt: c.updated, facts: new Map() })));
	const copies = new Map(waiters.filter(w => w.uid).map(w => [`${w.session}\0${w.uid}`, w]));
	for (const item of items) {
		if (item.state !== 'open' && !(item.state === 'claimed' && item.claim)) continue;
		const links = itemWaits(item);
		if (!links.length && item.until === undefined) continue;
		const session = item.claim?.by ?? (item.posted.by.startsWith('session:') ? item.posted.by.slice(8) : '');
		// The holder's mirrored item and its imported todo are one waiter, even if the cap arrives a look later.
		const uid = item.claim?.uid ?? item.id;
		const copy = item.claim?.uid ? copies.get(`${session}\0${uid}`) : undefined;
		if (copy) copy.held = item;
		waiters.push({ session, uid, item, id: 0, links, until: item.until, ticketSince: copy?.ticketSince, facts: new Map() });
	}
	await Promise.all(waiters.map(async w => {
		const entries = await Promise.all(w.links.map(async link => {
			const scope = /^(item|ticket):/.test(link) ? (w.item ?? w.held)?.project : undefined;
			const key = `${scope ?? ''}\0${link}`;
			if (!lookups.has(key)) lookups.set(key, resolve(link, scope));
			return [link, await lookups.get(key)!] as const;
		}));
		w.facts = new Map(entries.filter(([, fact]) => !w.inferred || !fact.unknown));
	}));
	const rows: Waiter[] = [];
	for (const w of waiters) {
		if (w.item) {
			const observations = new Map<string, LinkState>();
			for (const [link, fact] of w.facts) {
				const observed = observation(link, fact);
				if (observed !== undefined) observations.set(link, observed);
			}
			const reached = observeWaits(w.item, observations, now);
			if (!reached) continue;
			for (const link of w.links) {
				const state = reached[link]?.state;
				if (!observations.has(link) && state) w.facts.set(link, { state });
			}
		}
		if (!w.session || w.session.startsWith('script:')) continue;
		if (w.until !== undefined) w.facts.set(`time:${w.until}`, { state: timeBlocked(w.until, now) ? 'open' : 'landed' });
		w.links = [...w.facts.keys()];
		rows.push(w);
	}
	return rows;
}
