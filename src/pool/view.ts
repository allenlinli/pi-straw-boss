import { basename } from 'node:path';
import type { PoolFacts } from './cap.ts';
import type { Item } from './rule.ts';
import type { PoolReader, PoolSnapshot } from './reader.ts';
import { projectLinks } from './waitstore.ts';
import { readItems, readPools } from './store.ts';
import { type PoolStatus, poolStatus, statusText } from './viewstatus.ts';

/** The head page and /boss board. Paired browsers get the same rows without `ticket` or `waitsOn`. No task text past its subject. */
export interface PoolRow extends PoolStatus {
	id: string; project: string; kind: Item['kind']; subject: string; points: number; holder?: string; due?: number;
}
/** Open first, oldest first; resolve links only for the 50 displayed rows. */
export function poolRows(stateDir: string, reader?: PoolReader): PoolRow[] {
	// Reuse the records that supplied the rows, even for a prerequisite outside the display cut.
	// A pending push may name a different project; projectLinks still looks that one up itself.
	const snapshots = new Map<string, PoolSnapshot>();
	const items = (reader?.projects() ?? readPools(stateDir)).flatMap(({ key }) => {
		if (!reader) return readItems(stateDir, key);
		const snapshot = reader.read(key);
		if (snapshot.project !== undefined) snapshots.set(snapshot.project, snapshot);
		return snapshot.items;
	}).filter(it => it.state === 'open' || it.state === 'claimed');
	const status = poolStatus(projectLinks(project => snapshots.get(project)?.links()));
	return items.sort((a, b) => Number(a.state === 'claimed') - Number(b.state === 'claimed') || a.posted.at - b.posted.at).slice(0, 50).map(it => ({
		...status(it), id: it.id, project: basename(it.project), kind: it.kind, subject: it.task.subject.slice(0, 120), points: it.task.points ?? 1,
		...(it.claim && { holder: it.claim.by.slice(0, it.claim.by.startsWith('script:') ? 40 : 8) }), ...(it.kind === 'standing' && it.due !== undefined && { due: it.due }),
	}));
}
export const poolLine = (f: Pick<PoolFacts, 'open' | 'claimed' | 'claimedPoints'>) => `pool ${f.open} open · ${f.claimed} claimed${f.claimedPoints ? ` (${f.claimedPoints} pts)` : ''}`;
export const poolText = (rows: PoolRow[], now: number) => rows.map(r =>
	`  ${r.id} ${statusText(r, now, r.holder ? ` by ${r.holder}` : '')} · ${r.project} · «${r.subject}» ${r.points} pt` +
	(r.kind === 'standing' ? ` · standing${r.due !== undefined ? `, due in ${Math.max(0, Math.round((r.due - now) / 60_000))} min` : ''}` : '') + (!r.waitsOn?.length && r.after ? ` · after ${r.after}` : ''));
