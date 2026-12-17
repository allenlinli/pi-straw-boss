import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { hostRows, launches, matchesLaunch, type Launch } from './launch-proof.ts';
import { runEndOf } from './run-end.ts';

interface Identity { id: string; file: string }
export interface HostManager { getSessionId(): string; getSessionFile(): string | undefined }
interface Run { id: string; name: string; agent?: string; persistent: boolean; delivery: string }
export interface HostAttempt { transferId: string; from: Identity; runs: readonly Run[] }
export interface HostReceipt extends HostAttempt { to: Identity }
type Send = ExtensionAPI['sendMessage'];
interface Hooks {
	send: Send;
	busy(): boolean;
	resume(): void;
	moveKept(from: Identity, to: Identity): void;
}
interface Load extends Hooks { pi: ExtensionAPI; ctx: ExtensionContext; identity?: Identity }
type Stage = { kind: 'prepared' | 'aborting' } | { kind: 'detached'; target?: string } | { kind: 'bound' | 'verified' | 'claimed'; to: Identity };
interface Offer extends HostAttempt {
	source: ExtensionAPI;
	stage: Stage;
	proofs: Map<string, Launch>;
	outbox: Map<string, Parameters<Send>>;
	flushing: boolean;
}
interface State {
	current?: Load;
	pending?: Offer;
	active?: HostReceipt;
	aborted?: HostAttempt;
	used: Set<string>;
	proofs: Map<string, Launch>;
	accepted: Set<string>;
	/** Ends retired by Maestro while the controller is away, or refused synchronously by pi after activation. */
	owed: Map<string, Parameters<Send>>;
	retired: WeakSet<ExtensionAPI>;
	steering: number;
}
// Shared by the main and the separately loaded host entry, across pi's teardown and re-import. No event-bus message creates an offer or binds a successor.
const SLOT = Symbol.for('pi-straw-boss/host-rotation/v1');
const state = (): State => ((globalThis as unknown as Record<symbol, State | undefined>)[SLOT] ??= {
	used: new Set(), proofs: new Map(), accepted: new Set(), owed: new Map(), retired: new WeakSet(), steering: 0,
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function identity(sm: HostManager): Identity | undefined {
	try {
		const id = sm.getSessionId(), file = sm.getSessionFile();
		if (id && file) return {id, file};
	} catch { /* retired */ }
}
const same = (a?: Identity, b?: Identity) => !!a && a.id === b?.id && a.file === b.file;
function sameAttempt(a: HostAttempt | undefined, b: HostAttempt) {
	return !!a && a.transferId === b.transferId && same(a.from, b.from) && a.runs.length === b.runs.length && a.runs.every((x,i) => {
		const y = b.runs[i];
		return x.id === y.id && x.name === y.name && x.agent === y.agent && x.delivery === y.delivery && x.persistent === y.persistent;
	});
}
function requireHost(ok: unknown, why = 'this session does not control the subagent host'): asserts ok {
	if (!ok) throw new Error(`Host rotation: ${why}`);
}
function live(load: Load | undefined, owner: Identity): load is Load {
	try { return !!load && same(load.identity, owner) && same(identity(load.ctx.sessionManager), owner); }
	catch { return false; }
}

/** Preserve ordinary (including in-memory) sessions until a rotation reserves the host. Reject a disposed API even when called with the new manager. */
export function controlsHost(sm?: HostManager, pi?: ExtensionAPI): boolean {
	const s = state();
	if (s.pending || (pi && s.retired.has(pi))) return false;
	if (!s.active) return true;
	return live(s.current, s.active.to) && (!pi || pi === s.current.pi) && (!sm || same(identity(sm), s.active.to));
}
/** A transferred terminal message must stay recoverable until pi acknowledges it, even past the ordinary queue cap. */
export function transferredRun(id: string): boolean {
	const s = state();
	return s.proofs.has(id) || s.pending?.proofs.has(id) === true;
}
export function hostLaunches(sm: ExtensionContext['sessionManager'], pi: ExtensionAPI) {
	return controlsHost(sm, pi) ? [...launches(sm, state().proofs).values()] : [];
}
export function beginSteer(): () => void {
	const s = state(); s.steering++;
	return () => { s.steering--; };
}

/** The surface calls this once per load, before Maestro registers its lifecycle hooks. */
export function registerHost(pi: ExtensionAPI, hooks: Hooks): Send {
	const s = state();
	pi.on('session_start', (event, ctx) => {
		const here = identity(ctx.sessionManager), p = s.pending;
		s.current = {pi, ctx, identity:here, ...hooks};
		if (p?.stage.kind === 'bound' && event.reason === 'new' && event.previousSessionFile === p.from.file && same(here, p.stage.to))
			p.stage = {kind:'verified', to:p.stage.to};
		if (!p && s.active && !same(here, s.active.to) && hostRows()?.size === 0 && !s.owed.size) {
			s.active = undefined;
			s.proofs.clear();
		}
	});
	// An ordinary /new, fork or /resume does not move custody. Some Maestro versions nevertheless retire the row before calling the new API.
	// Keep its end here until the exact owner returns. Then use the normal surface (including the ledger event and pi's message_end receipt).
	let retrying = false;
	const retry = () => {
		if (retrying || !s.owed.size || !controlsHost(undefined, pi)) return;
		retrying = true;
		try {
			for (const [id, args] of s.owed) {
				try { hooks.send(...args); } catch { return; }
				s.owed.delete(id);
			}
		} finally { retrying = false; }
	};
	pi.on('resources_discover', retry);
	pi.on('agent_settled', event => { if (!event.aborted) retry(); });
	pi.on('session_shutdown', (event, ctx) => {
		s.retired.add(pi);
		if (s.current?.pi !== pi) return;
		const p = s.pending;
		if (!p && s.active && live(s.current, s.active.to)) {
			// Include runs launched by this controller since its rotation, not just the inherited ones.
			const owned = launches(ctx.sessionManager, s.proofs);
			for (const [id,row] of hostRows() ?? []) {
				const proof = owned.get(id);
				if (proof && matchesLaunch(proof,row)) s.proofs.set(id,proof);
			}
		}
		if (p?.source === pi && p.stage.kind === 'prepared' && event.reason === 'new' && live(s.current, p.from) && same(identity(ctx.sessionManager),p.from))
			p.stage = {kind:'detached', target:event.targetSessionFile};
		s.current = undefined;
	});
	return (message, options) => {
		const p = s.pending, end = runEndOf(message);
		if (p) {
			// Maestro releases its outbox synchronously, before the controller releases this host. Never acknowledge an end before recording it.
			const stage = p.stage, owner = stage.kind === 'claimed' ? stage.to : stage.kind === 'prepared' || stage.kind === 'aborting' ? p.from : undefined;
			requireHost(owner && live(s.current, owner) && s.current.pi === pi && end);
			const proof = p.proofs.get(end.id);
			requireHost(proof && (!end.name || end.name === proof.name), 'unverified run end');
			if (!s.accepted.has(end.id) && !p.outbox.has(end.id)) p.outbox.set(end.id,[message,options]);
			return;
		}
		if (end && s.active && s.current?.pi === pi && !s.retired.has(pi)) {
			const proof = s.proofs.get(end.id);
			if (proof) {
				requireHost(!end.name || end.name === proof.name, 'wrong run name');
				if (s.accepted.has(end.id)) return;
				s.owed.set(end.id,[message,options]);
				s.accepted.add(end.id);
				retry();
				return;
			}
		}
		requireHost(controlsHost(undefined,pi));
		if (end && s.accepted.has(end.id)) return;
		hooks.send(message,options);
	};
}

function binder(p: Offer) {
	return { bind(sm: HostManager) {
		const to = identity(sm), stage = p.stage;
		requireHost(state().pending === p && to && to.id !== p.from.id && to.file !== p.from.file, 'invalid destination');
		if (stage.kind === 'bound' && same(stage.to,to)) return;
		requireHost(stage.kind === 'detached' && (stage.target === undefined || stage.target === to.file), 'wrong teardown or target');
		p.stage = {kind:'bound', to};
	} };
}

export function prepareHost(attempt: HostAttempt) {
	const s = state(), { current, pending } = s, {from, transferId, runs} = attempt;
	requireHost(live(current, from));
	if (pending) {
		requireHost(pending.source === current.pi && pending.stage.kind === 'prepared' && sameAttempt(pending,attempt));
		return binder(pending);
	}
	requireHost(controlsHost(current.ctx.sessionManager,current.pi) && UUID.test(transferId) && !s.used.has(transferId.toLowerCase()), 'wrong owner or stale attempt');
	requireHost(!s.owed.size, 'a retired child still owes this controller a result');
	requireHost(!s.steering && !current.busy(), 'a steer or resume fallback is in flight');
	const rows = hostRows(), proofs = new Map<string,Launch>();
	requireHost(rows && rows.size === runs.length, 'run inventory changed');
	const owned = launches(current.ctx.sessionManager,s.proofs);
	for (const run of runs) {
		const row = rows.get(run.id), launch = owned.get(run.id);
		requireHost(!proofs.has(run.id) && !s.accepted.has(run.id) && launch && matchesLaunch(launch,row) && row.name === run.name && row.agent === run.agent &&
			!row.persistent && run.persistent === false && row.lifecycle.delivery === 'pending' && run.delivery === 'pending', `unverified launch ${run.id}`);
		proofs.set(run.id,launch);
	}
	s.used.add(transferId.toLowerCase());
	s.aborted = undefined;
	s.pending = {transferId,from:{...from},runs:runs.map(r=>({...r})), source:current.pi, proofs, stage:{kind:'prepared'}, outbox:new Map(), flushing:false};
	return binder(s.pending);
}

function destination(r: HostReceipt) {
	const {pending:p,active,current} = state();
	requireHost(live(current,r.to));
	if (!p) {
		requireHost(sameAttempt(active,r) && same(active?.to,r.to));
		return;
	}
	requireHost(sameAttempt(p,r) && (p.stage.kind === 'verified' || p.stage.kind === 'claimed') && same(p.stage.to,r.to));
	return p;
}
export function claimHost(r: HostReceipt): void {
	const p = destination(r);
	if (!p || p.stage.kind === 'claimed') return;
	// Maestro has not released its outbox yet. A changed live row is not authenticated by the successor's local entries.
	const rows = hostRows();
	requireHost(rows && [...rows.keys()].every(id => p.proofs.has(id)), 'run inventory changed');
	for (const [id,proof] of p.proofs) {
		const row = rows.get(id);
		requireHost(row ? matchesLaunch(proof,row) : p.outbox.has(id), `lost launch proof ${id}`);
	}
	p.stage = {kind:'claimed',to:{...r.to}};
}

/** A synchronous send failure leaves only the unsent suffix. No tool can run while a retry is needed. */
function release(s: State, p: Offer, current: Load) {
	requireHost(!p.flushing);
	p.flushing = true;
	try {
		for (const [id,args] of p.outbox) {
			current.send(...args);
			s.accepted.add(id);
			p.outbox.delete(id);
		}
		current.resume();
	} finally { p.flushing = false; }
	const {from,transferId,runs} = p;
	if (p.stage.kind === 'claimed') {
		current.moveKept(from,p.stage.to);
		s.active = {from,transferId,runs,to:p.stage.to};
		s.proofs = p.proofs;
	} else s.aborted = {from,transferId,runs};
	s.pending = undefined;
}
export function activateHost(r: HostReceipt): void {
	const p = destination(r), s = state();
	if (!p) return;
	requireHost(p.stage.kind === 'claimed' && s.current);
	release(s,p,s.current);
}
export function abortHost(a: HostAttempt): void {
	const s = state(), {current,pending:p} = s;
	requireHost(live(current,a.from));
	if (!p) return requireHost(sameAttempt(s.aborted,a));
	requireHost(sameAttempt(p,a) && p.source === current.pi && (p.stage.kind === 'prepared' || p.stage.kind === 'aborting'));
	p.stage = {kind:'aborting'};
	release(s,p,current);
}
