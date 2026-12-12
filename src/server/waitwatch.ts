import { settleReleases } from '../pool/releases.ts';
import { createHash } from 'node:crypto';
import type { MainCap } from '../capacity.ts';
import { CLOSEOUT_MS } from '../closeoutrule.ts';
import { lineageFiles } from '../ownersources.ts';
import { lineageOf } from '../pool/lineage.ts';
import type { Item } from '../pool/rule.ts';
import { idOfFile } from '../stragglerscan.ts';
import type { CarFile } from '../train/cars.ts';
import type { poolSent } from './poolsent.ts';
import { ticketProgress } from './waitresolve.ts';
import { resolveWaiters } from './waiters.ts';

export interface WaitDelivery {
	live: ReadonlySet<string>;
	tell(session: string, text: string, key: string): Promise<boolean>;
	tower(workspace: string | undefined, text: string, key: string): Promise<boolean>;
}
export interface WaitDeps {
	stateDir: string; now(): number; waitCars?(): readonly CarFile[];
	waitDelivery?(): Promise<WaitDelivery | undefined>;
}
const WEEK = 7 * 24 * 3_600_000;
const taskKey = (w: { id: number; uid?: string }) => w.uid ?? `#${w.id}`;
export function createWaitWatch(d: WaitDeps, sent: ReturnType<typeof poolSent>) {
	let caps: readonly MainCap[] = [], items: readonly Item[] = [], again = false, minute = false, running: Promise<void> | undefined;
	const look = async () => {
		const snapshot = caps, pool = items, periodic = minute;
		minute = false;
		const now = d.now(), cutoff = now - WEEK, expired = periodic && snapshot.length ? Object.entries(sent.marks).flatMap(([k, at]) => k.startsWith('wake:') && at <= cutoff ? [k] : []) : [];
		if (periodic) await settleReleases(d.stateDir, now);
		else await Promise.resolve(); // leave the car setter before resolving the snapshot
		const cars = snapshot.some(c => c.waits?.length) || pool.some(i => i.waitsOn?.length || i.after?.length) ? d.waitCars?.() ?? [] : [];
		const waiters = await resolveWaiters(d.stateDir, snapshot, pool, cars, now);
		const progress = ticketProgress(cars);
		const due = waiters.some(w => w.links.some(l => w.facts.get(l)?.state !== 'open' || progress.has(l)));
		if (!expired.length && (!due || !d.waitDelivery)) return;
		const routing = await lineageFiles(d.stateDir), chains = new Map<string, string[]>();
		const lineage = (id: string) => { let chain = chains.get(id); if (!chain) chains.set(id, chain = lineageOf(d.stateDir, id, routing)); return chain; };
		if (expired.length) {
			const active = new Set(waiters.map(w => `${lineage(w.session).at(-1)}:${taskKey(w)}`));
			const recoverable = new Set(routing.records.map(r => idOfFile(r.record.file)));
			for (const { record } of routing.closeouts) if (now - record.at <= CLOSEOUT_MS) recoverable.add(record.main.session);
			const stale = expired.filter(k => {
				const [, session, task] = k.split(':'); if (!session) return false;
				const head = lineage(session).at(-1)!;
				return !recoverable.has(session) && !recoverable.has(head) && !active.has(`${head}:${task}`);
			});
			for (const k of stale) delete sent.marks[k];
			if (stale.length) await sent.save(); // persists even when pool offers are disabled
		}
		if (!due || !d.waitDelivery) return;
		const prior = new Map<string, Set<string>>();
		for (const mark of Object.keys(sent.marks)) if (mark.startsWith('wake:')) { const [, session, task] = mark.split(':'); if (session && task) { if (!prior.has(task)) prior.set(task, new Set()); prior.get(task)!.add(session); } }
		let delivery: WaitDelivery | undefined;
		for (const w of waiters) {
			const chain = lineage(w.session), target = chain.at(-1)!, task = taskKey(w);
			const aliases = [...new Set([w.session, target, ...(prior.get(task) ?? [])])].filter(s => lineage(s).at(-1) === target);
			const key = (s: string, link: string, state: string) => `wake:${s}:${task}:${link}:${state}`;
			const last = (link: string, state: string) => aliases.reduce((at, s) => Math.max(at, sent.marks[key(s, link, state)] ?? -Infinity), -Infinity);
			// An item has its own proofs. A todo can outlive the car book or the closure index too.
			const reached = w.links.filter(l => w.facts.get(l)?.state === 'landed' || (!w.item && w.facts.get(l)?.state === 'open' && last(l, 'landed') > Math.max(last(l, 'ambiguous'), last(l, 'returned'), last(l, 'dropped')))).length;
			const label = w.item?.id ?? `todo #${w.id}`, all = reached === w.links.length;
			for (const l of w.links) {
				const f = w.facts.get(l)!;
				if (f.state === 'open') {
					for (const [car, detail] of progress.get(l) ?? []) {
						const part = `progress:${l}:${car}`;
						if (last(part, 'landed') === -Infinity && !(await send(key(target, part, 'landed'), `sb: ${label} waits on ${l}: progress: ${detail}`))) return;
					}
					continue;
				}
				const k = key(target, l, f.state), previous = last(l, f.state);
				if (previous !== -Infinity) {
					// A known state can become current again without a second notice. Keep the order across a restart.
					const contrary = f.state === 'landed' ? last(l, 'ambiguous') : f.state === 'ambiguous' ? last(l, 'landed') : -Infinity;
					if (contrary >= previous && now > previous) { sent.marks[k] = now; await sent.save(); }
					continue;
				}
				const text = l.startsWith('time:')
					? `sb: ${label}: time reached (${new Date(w.until!).toISOString()}).${!w.item && w.links.length > 1 && all ? ` All links reached; clear the wait on #${w.id}.` : ''}`
					: `sb: ${label} waits on ${l}${f.detail ?? `: ${f.state}`} (${reached} of ${w.links.length} links reached)${!w.item && all ? `: clear waitsOn and take #${w.id}.` : '.'}`;
				if (!(await send(k, text))) return;
			}
			async function send(k: string, text: string) {
				delivery ??= await d.waitDelivery?.(); if (!delivery) return false;
				const msg = `wait-${createHash('sha256').update(k).digest('hex').slice(0, 32)}`;
				let ok: boolean;
				if (delivery.live.has(target)) ok = await delivery.tell(target, text, msg);
				else {
					const ws = [...chain].reverse().map(id => routing.records.find(r => idOfFile(r.record.file) === id)?.record.workspace ?? routing.closeouts.find(r => r.record.main.session === id)?.record.main.workspace).find(Boolean);
					ok = await delivery.tower(ws, `Waiter ${target} is not live. ${text}`, msg + '-tower');
				}
				if (ok) { sent.marks[k] = d.now(); await sent.save(); }
				return true;
			}
		}
	};
	const kick = (): Promise<void> => {
		again = true;
		return running ??= (async () => { try { do { again = false; await look(); } while (again); } finally { running = undefined; } })();
	};
	return { kick, update(c: readonly MainCap[], i: readonly Item[]) { caps = c; items = i; minute = true; return kick(); } };
}
