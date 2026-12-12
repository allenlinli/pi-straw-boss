import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from '../capacity.ts';
import { planBatch } from './movewaits.ts';
import type { Item } from './rule.ts';
import { sideLock } from './side.ts';
import { isItemId, lockWait, newItemId, poolDir, poolKey, poolsDir, postItemOnce } from './store.ts';
import { untilOf } from './timeblock.ts';
import { moveWaitRefusal } from './waitguard.ts';

type Task = Record<string, unknown>;
interface Move { from: string; moveId: string; tasks: Task[] }
interface Attempt { project: string; now: number; until?: number; verified: boolean }
interface Pending { key: string; batch: string; until?: number; carried: (number | null)[]; ids?: string[] }
const digest = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const deadline = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && Math.abs(x) <= 8.64e15;
function read(file: string) {
	try { return readFileSync(file, 'utf8'); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

/** A pending move is local to its original project, even if the sweep later finds a different cwd.
 * Only the source ledger proves a move or an urgent task. This file remembers times, never proof. */
function pending(file: string, key: string, batch: string, size: number): Pending | undefined {
	const text = read(file);
	if (text === undefined) return;
	const p: Pending = JSON.parse(text);
	if (p?.key !== key || p.batch !== batch) throw new Error('retry the original pool move in its project with the whole batch');
	if (((p.until !== undefined || !p.ids) && !deadline(p.until)) || !Array.isArray(p.carried) || p.carried.length !== size || !p.carried.every(at => at === null || deadline(at))
		|| (p.ids !== undefined && (!Array.isArray(p.ids) || p.ids.length !== size || !p.ids.every(isItemId) || new Set(p.ids).size !== size))) throw new Error('cannot read the pending pool move');
	return p;
}

/** Serialize the session and the startup sweep. Keep the absolute time separately from each todo's
 * own wait, so a corrected post can replace the former without shortening the latter. Reserve ids
 * before writing the first item: a retry after an interrupted write reuses the same records. */
export function ingestMove(state: string, m: Move, o: Attempt, prepare: (task: Task, after: string[], id: string, until?: number) => Item): Item[] {
	const { key } = poolKey(o.project), dir = join(poolsDir(state), 'move-posts'), name = digest([m.from, m.moveId]);
	const mark = join(poolDir(state, key), 'ingested'), file = join(dir, name);
	return sideLock(dir, name, () => {
		// Earlier versions used just moveId. New marks cannot be consumed by another poster.
		if (read(join(mark, 'source', name)) !== undefined || read(join(mark, encodeURIComponent(m.moveId))) !== undefined) return [];
		const { batch: tasks, after, order } = planBatch(m.tasks);
		const batch = digest(tasks.map((t, i) => [t.id, t.uid, after[i]])), previous = pending(file, key, batch, tasks.length);
		if (previous && o.until !== undefined && !o.verified) throw new Error('only the original poster can correct a pending deadline');
		const until = previous?.ids ? previous.until : o.until ?? previous?.until;
		const carried = tasks.map((t, i) => {
			const metadata = t.metadata as Task | undefined, at = untilOf(metadata?.until), saved = previous?.carried[i];
			if (saved == null || (at !== undefined && at >= saved)) return at ?? null;
			tasks[i] = { ...t, metadata: { ...metadata, until: new Date(saved).toISOString() } };
			return saved;
		});
		const attempt = { key, batch, until, carried };
		// A rejected correction must not shorten the previous wait. Only a valid post replaces it.
		if (o.verified && !previous?.ids && o.until !== undefined && o.until > (previous?.until ?? -Infinity)) writeJson(dir, name, attempt);
		const no = moveWaitRefusal(state, o.project, tasks, o.now, until);
		if (no) throw new Error(no);
		const ids = previous?.ids ?? tasks.map(() => newItemId());
		const posted = tasks.map((task, i) => prepare(task, after[i].map(j => ids[j]), ids[i], until));
		writeJson(dir, name, { ...attempt, ids });
		for (const i of order) posted[i] = postItemOnce(state, posted[i]).item;
		writeJson(join(mark, 'source'), name, { at: o.now, items: ids });
		rmSync(file, { force: true });
		return posted;
	}, o.verified ? lockWait.ms : 0);
}
