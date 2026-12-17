import { isDeepStrictEqual } from 'node:util';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { TrackedRun } from '@weihung1017/maestro/core/tracked-runs';
import { runningChildren } from '../fork.ts';
import { hostState } from '../host/state.ts';
import type { Kit } from '../state.ts';

export interface Address { id: string; file: string }
export interface HostAttempt { transferId: string; from: Address; runs: TrackedRun[] }
export interface HostReceipt extends HostAttempt { to: Address }
export interface Binder { bind(sm: SessionManager): void }
/** Each adapter throws on a mismatch. Retrying claim after activation verifies the same receipt. */
export interface RotationParticipants {
	host: {
		prepareHost(a: HostAttempt): Binder;
		abortHost(a: HostAttempt): void;
		claimHost(r: HostReceipt): void;
		activateHost(r: HostReceipt): void;
	};
	board: {
		prepare(a: HostAttempt): void | Promise<void>;
		abort(a: HostAttempt): void | Promise<void>;
		claim(r: HostReceipt): void | Promise<void>;
		activate(r: HostReceipt): void | Promise<void>;
	};
	children?: true;
}
export interface Inventory { count: number; runs: TrackedRun[]; host: boolean }
type Op = 'probe' | 'prepare' | 'claim' | 'receipt' | 'abort' | 'activate';
type Service = 'todo-ledger' | 'maestro';
interface Reply { ok?: unknown; count?: unknown; transferId?: unknown; runs?: unknown; bind?: unknown; reason?: unknown; unresolved?: unknown }
export class Refusal extends Error {}
const issue = (service: Service, op: Op, why: string) => `${service} rotation ${op}: ${why}`;

/** One synchronous slot. The immutable question binds Maestro's run-only reply to the exact files and UUID. */
function request(k: Kit, service: Service, op: Op, from: string, transferId?: string, to?: string, optional = false) {
	let writes = 0, out: Reply | undefined;
	const q = Object.freeze(Object.defineProperty({ v: 1, mode: 'rotate', op, from, ...(transferId && { transferId }), ...(to && { to }) }, 'out', {
		get: () => out, set(value: Reply) { writes++; out = value; },
	}));
	k.pi.events.emit(`${service}:transfer`, q);
	if (!writes && optional) return;
	if (writes !== 1 || !out || typeof out !== 'object' || Array.isArray(out) || 'then' in out) throw new Error(issue(service, op, 'no unique synchronous reply'));
	if (out.ok === false) throw new Refusal(issue(service, op, String(out.reason ?? out.unresolved ?? 'refused')));
	if (out.ok !== true || out.reason !== undefined || out.unresolved !== undefined || out.transferId !== transferId && (service === 'todo-ledger' || out.transferId !== undefined)) throw new Error(issue(service, op, 'invalid receipt'));
	return out;
}
function countOf(out: Reply) {
	if (typeof out.count !== 'number' || !Number.isSafeInteger(out.count) || out.count < 0) throw new Error('Invalid ledger rotation count');
	return out.count;
}
function runsOf(out: Reply) {
	const ids = new Set<string>();
	if (!Array.isArray(out.runs)) throw new Error('Missing Maestro rotation inventory');
	const runs: TrackedRun[] = [];
	for (const r of out.runs) {
		if (!r || typeof r.id !== 'string' || !r.id || ids.has(r.id) || typeof r.name !== 'string' || !r.name || (r.agent !== undefined && typeof r.agent !== 'string') || r.persistent !== false || r.delivery !== 'pending') throw new Error('Invalid or unsupported Maestro rotation run');
		ids.add(r.id);
		runs.push({ id: r.id, name: r.name, persistent: false, delivery: 'pending', ...(r.agent !== undefined && { agent: r.agent }) });
	}
	return runs;
}
export function participants(k: Kit, runs: TrackedRun[]) {
	const p = k.rotation;
	if (!p?.host || !p.board || hostState()?.state !== 'active' || ![p.host.prepareHost, p.host.abortHost, p.host.claimHost, p.host.activateHost, p.board.prepare, p.board.abort, p.board.claim, p.board.activate].every(f => typeof f === 'function')) throw new Error('Rotation needs the active host and board transfer adapters');
	if (runs.length && p.children !== true) throw new Error('Live subagent rotation is not enabled');
	return p;
}
export function probeParticipants(k: Kit): Inventory | undefined {
	const status = hostState()?.state, host = status === 'active';
	if (status === 'failed' || status === 'pending') throw new Error('Subagent host is unavailable for rotation');
	const from = k.me(), file = k.s.file;
	if (!file && host) throw new Error('Host rotation needs a persisted session');
	const maestro = file && request(k, 'maestro', 'probe', file, undefined, undefined, !host);
	const runs = maestro ? runsOf(maestro) : [];
	if (!host && (runs.length || runningChildren()?.length)) throw new Error('Live subagents need a verified host transfer');
	if (host) participants(k, runs);
	const ledger = request(k, 'todo-ledger', 'probe', from, undefined, undefined, !host);
	if (!ledger) return;
	if (!file) throw new Error('Ledger rotation needs a persisted session');
	return { host, runs, count: countOf(ledger) };
}
export function exchange(k: Kit, service: Service, op: Exclude<Op, 'probe'>, a: HostAttempt, count: number, to?: Address): Binder | undefined {
	const key = service === 'todo-ledger' ? 'id' : 'file';
	const out = request(k, service, op, a.from[key], a.transferId, to?.[key])!;
	if (service === 'todo-ledger' ? countOf(out) !== count : !isDeepStrictEqual(runsOf(out), a.runs)) throw new Error(issue(service, op, 'inventory changed'));
	if (op !== 'prepare') return;
	if (typeof out.bind !== 'function') throw new Error(issue(service, op, 'missing setup binder'));
	return { bind: out.bind as Binder['bind'] };
}
