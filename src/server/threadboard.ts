import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { artifacts, launchScripts, readJson } from '../netdata.ts';
import { canonical } from '../history.ts';
import { boardPath, here, intentPath, pointer, same, sameTerminal, store, uuid, type Attempt, type Board, type Intent, type Inventory, type Pair } from '../transfer/board-record.ts';
import { safeName, type Tie } from './childtie.ts';
import type { Reply } from './socket.ts';
import type { Gate } from '../review/flow.ts';

interface ThreadInfo { owner: string; id: string; created: number; worker: string; reviewer: string; gate: Gate; seen: { worker?: string; reviewer?: string } }
const match = (p: Pair, t: ThreadInfo) => p.owner === t.owner && p.thread === t.id && p.created === t.created;
const current = (b: Board) => b.owners.at(-1)!;
const mine = (b: Board, t: ThreadInfo) => t.owner === current(b).id || b.pairs.some(p => match(p, t));
function requireBoard(ok: unknown, reason = 'stale or mismatched board attempt'): asserts ok {
	if (!ok) throw new Error(reason);
}
const activity = (file: string, id: string) => join(artifacts(file), 'subagent-activity', `${id}.json`);
const knownFile = (b: Board, first: number, id: string, file: string) => b.owners.slice(first).some(o => canonical(activity(o.file, id)) === file);
function launched(file: string, name: string, id: string) {
	const scripts = launchScripts(artifacts(file)).filter(s => s.id === id && s.session);
	const script = scripts[0]?.script;
	return scripts.length === 1 && !!script && (script === `${name}-${id}.sh` || script.replace(/-resume-\d+\.sh$/, '') === name);
}
function inventory(b: Board, a: Attempt, all: ThreadInfo[], open: ThreadInfo[]): Inventory {
	const runs = a.runs.map(({ id }) => ({ id, first: b.runs.find(r => r.id === id)?.first ?? b.owners.length - 1 }));
	requireBoard(new Set(runs.map(r => r.id)).size === runs.length && a.runs.every(r => /^[\w.:@-]{1,128}$/.test(r.id) && r.name && !r.persistent && r.delivery === 'pending'), 'invalid board run inventory');
	// A close can precede either final result. Carry its reference while a recorded member still has that run, never for an unrelated same-name launch.
	const live = (t: ThreadInfo) => Object.values(t.seen).some(file => runs.some(r => knownFile(b, r.first, r.id, file)));
	const pairs = all.filter(t => mine(b, t) && (open.includes(t) || live(t))).map(t => {
		const prior = b.pairs.find(p => match(p, t)), launch = t.gate.launch;
		const deferred = prior && !prior.reviewer;
		const reviewerOwner = deferred ? current(b).id : prior?.reviewerOwner ?? t.owner;
		const member = (as: 'worker' | 'reviewer') => {
			const choices = a.runs.filter(r => safeName(r.name) === t[as]);
			const seen = t.seen[as], done = !choices.length && seen ? readJson(seen) : undefined;
			const terminal = seen && done?.phase === 'done' && done.runningChildId === basename(seen, '.json') ? basename(seen, '.json') : undefined;
			const id = choices.length === 1 ? choices[0]!.id : terminal;
			const source = as === 'worker' ? t.owner : reviewerOwner;
			const first = terminal ? b.owners.findIndex(o => o.id === source) : runs.find(r => r.id === id)?.first;
			// A later controller's launch is bound by the durable claim outcome or first contact, never just by name.
			const expected = as === 'reviewer' && deferred ? (launch && launch.state !== 'vacant' ? launch.child : undefined) : prior?.[as];
			requireBoard(id && first !== undefined && b.owners[first]?.id === source && (!prior || expected === id), `unaccounted ${t.id} ${as}`);
			if (as === 'reviewer' && launch && launch.state !== 'vacant' && launch.child) requireBoard(launch.child === id, `wrong ${t.id} reviewer`);
			// Before the first post there may be no activity file yet. A terminal member, by contrast, needs the actual recorded tie and a final activity record.
			requireBoard(launched(b.owners[first]!.file, t[as], id) && (!seen || knownFile(b, first, id, seen)), `unverified ${t.id} ${as} launch`);
			return id;
		};
		const pair = { owner: t.owner, thread: t.id, created: t.created, worker: member('worker') };
		if (!prior?.reviewer && !t.seen.reviewer && (!launch || launch.state === 'vacant') && !a.runs.some(r => safeName(r.name) === t.reviewer)) return pair;
		return { ...pair, reviewer: member('reviewer'), reviewerOwner };
	});
	return { runs, pairs };
}

/** A single writer (the threads server). No child tie, thread owner, post, wait or ledger event is rewritten. */
export function threadBoards(dir: string, all: () => ThreadInfo[], open: () => ThreadInfo[], resumed: (owner: string) => void) {
	const owners = new Map<string, Board>(), used = new Set<string>();
	const index = (b: Board) => {
		for (const o of b.owners) owners.set(o.id, b);
		if (b.pending?.to) owners.set(b.pending.to.id, b);
		for (const id of b.spent) used.add(id);
	};
	const commit = (b: Board) => {
		// An index written before a crash cannot authorize a transfer: readers need the committed owner as well.
		for (const o of [current(b), b.pending?.to]) if (o) store(pointer(o.file), { dir, root: b.root });
		store(boardPath(dir, b.root), b);
		index(b);
	};
	function change(q: Intent) {
		const a = q.attempt, { from, transferId } = a;
		requireBoard(uuid(transferId));
		const b = owners.get(from.id) ?? { root: transferId, owners: [from], place: q.place, runs: [], pairs: [], spent: [] } as Board;
		const p = b.pending;
		const placing = !p && (q.op === 'prepare' || q.op === 'abort');
		requireBoard(placing ? sameTerminal(b.place, q.place) : here(b.place, q.place), 'board pane changed');
		if (q.op === 'claim' || q.op === 'activate') {
			const { to, ...source } = q.attempt;
			if (!p && equal(b.active, q.attempt) && same(current(b), to)) {
				requireBoard(b.pairs.every(pair => all().some(t => match(pair, t))), 'a transferred thread disappeared');
				return;
			}
			requireBoard(p && equal(p.attempt, source) && same(current(b), from) && (!p.to || same(p.to, to)));
			requireBoard(p.pairs.every(pair => all().some(t => match(pair, t))), 'a transferred thread disappeared');
			if (q.op === 'claim') {
				if (p.to) return;
				requireBoard(!owners.has(to.id) && !all().some(t => t.owner === to.id), 'the destination already owns a board');
				return commit({ ...b, pending: { ...p, to } });
			}
			requireBoard(p.to && same(p.to, to), 'unclaimed board');
			commit({ ...b, owners: [...b.owners, to], runs: p.runs, pairs: p.pairs, active: q.attempt, key: randomUUID(), pending: undefined });
			return resumed(to.id);
		}
		requireBoard(same(current(b), from));
		if (p) {
			requireBoard(equal(p.attempt, a) && !p.to);
			if (q.op === 'prepare') return;
		} else {
			if (q.op === 'abort' && equal(b.aborted, a)) return;
			requireBoard(!used.has(transferId));
		}
		const spent = p ? b.spent : [...b.spent, transferId];
		if (q.op === 'abort') {
			commit({ ...b, pending: undefined, aborted: a, spent });
			if (p) resumed(from.id);
			return;
		}
		requireBoard(q.op === 'prepare');
		commit({ ...b, place: q.place, pending: { ...inventory(b, a, all(), open()), attempt: a }, spent, aborted: undefined });
	}
	return {
		load() {
			let files: string[];
			try { files = readdirSync(join(dir, '.boards')); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
			for (const f of files) if (f.endsWith('.json')) {
				const b = JSON.parse(readFileSync(join(dir, '.boards', f), 'utf8')) as Board;
				requireBoard(uuid(b.root) && `${b.root}.json` === f && b.owners.length);
				index(b);
			}
		},
		apply(nonce: unknown): Reply {
			try {
				requireBoard(uuid(nonce));
				const path = intentPath(dir, nonce), q = JSON.parse(readFileSync(path, 'utf8')) as Intent;
				rmSync(path);
				change(q);
				return { ok: true, op: q.op, transferId: q.attempt.transferId, echo: q.echo };
			} catch (e) { return { ok: false, error: (e as NodeJS.ErrnoException).code ? 'board intent or record unavailable' : (e as Error).message }; }
		},
		allowed(owner: string, key?: unknown) {
			const b = owners.get(owner);
			return !b || (!b.pending && current(b).id === owner && b.key === key);
		},
		controller(t: ThreadInfo) {
			const b = owners.get(t.owner);
			return !b ? t.owner : !b.pending && mine(b, t) ? current(b).id : undefined;
		},
		reviewer(t: ThreadInfo) {
			const b = owners.get(t.owner);
			return (b?.pending?.pairs ?? b?.pairs)?.find(p => match(p, t))?.reviewer;
		},
		reviewerSource(t: ThreadInfo) {
			const b = owners.get(t.owner), pair = b && (b.pending?.pairs ?? b.pairs).find(p => match(p, t));
			if (!b || !pair) return;
			return pair.reviewer ? b.owners.find(o => o.id === (pair.reviewerOwner ?? t.owner)) : current(b);
		},
		owns(owner: string, t: ThreadInfo) {
			const b = owners.get(owner);
			return b ? current(b).id === owner && mine(b, t) : owner === t.owner;
		},
		/** A fallback may start in any verified intermediate owner's directory. Its public run id, not its name, follows the live pair. */
		member(t: ThreadInfo, tie: Tie, as: 'worker' | 'reviewer') {
			const b = owners.get(t.owner), pair = b && (b.pending?.pairs ?? b.pairs).find(p => match(p, t));
			if (!b) return tie.parent === t.owner;
			const run = (b.pending?.runs ?? b.runs).find(r => r.id === tie.child);
			if (!pair) return tie.parent === t.owner && (!run || b.owners[run.first]?.id === t.owner);
			if (as === 'reviewer' && !pair.reviewer) {
				// A claim can reach first contact before Maestro acknowledges the start. see() commits the exact child in the gate.
				const launch = t.gate.launch, source = current(b);
				return !b.pending && !run && !!launch && launch.state !== 'vacant' && (!launch.child || launch.child === tie.child) &&
					tie.parent === source.id && canonical(activity(source.file, tie.child)) === tie.activityFile && launched(source.file, t.reviewer, tie.child);
			}
			if (pair[as] !== tie.child || !run) return false;
			return knownFile(b, run.first, tie.child, tie.activityFile) || (!!b.pending?.to && canonical(activity(b.pending.to.file, tie.child)) === tie.activityFile);
		},
		/** A newly launched fallback may not have called thread-member yet. Don't abandon the pair on the old attempt's done file. */
		replacing(t: ThreadInfo, as: 'worker' | 'reviewer', seen: string) {
			const b = owners.get(t.owner), pair = b && (b.pending?.pairs ?? b.pairs).find(p => match(p, t));
			if (!b || !pair) return false;
			const id = pair[as], run = (b.pending?.runs ?? b.runs).find(r => r.id === id);
			if (!id || !run) return false;
			const chain = [...b.owners.slice(run.first), ...(b.pending?.to ? [b.pending.to] : [])];
			for (const o of chain.reverse()) {
				const file = activity(o.file, id);
				if (canonical(file) === seen) break;
				const row = readJson(file);
				if (row?.runningChildId === id && launched(o.file, t[as], id)) return ['starting', 'active', 'waiting'].includes(String(row.phase));
			}
			return false;
		},
	};
}
