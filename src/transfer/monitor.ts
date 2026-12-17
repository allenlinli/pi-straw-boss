import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// The active local monitor runtime owns the work and its durable receipts. No command, output or session path crosses this boundary.
export type Mode = 'handover' | 'rotate';
interface Address { mode: Mode; from: string; to?: string }
interface Query extends Address { op: 'probe' | 'prepare' | 'claim' | 'receipt' | 'abort'; transferId?: string }
interface Reply { ok: boolean; transferId?: string; active?: boolean; unresolved?: string[] }
const id = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const valid = (value: unknown): value is string => typeof value === 'string' && id.test(value);
const failed = (why: string) => new Error(`Unresolved monitor/loop transfer: ${why}. Check MonitorList and LoopList in the original and destination sessions before continuing; do not repeat commands.`);

function request(pi: ExtensionAPI, input: Query, required = true): Reply {
	if (!input.from || input.to === input.from || (input.transferId !== undefined && !valid(input.transferId))) throw failed('invalid address or transfer id');
	let writes = 0, out: Reply | undefined;
	const q = Object.defineProperty({ v: 1, ...input }, 'out', { get: () => out, set(v: Reply | undefined) { writes++; out = v; } }) as Query & { out?: Reply };
	try { pi.events.emit('todo-monitor:transfer', q); } catch { throw failed(`${input.op} did not answer`); }
	// Legacy tools register without a transfer handler. Absence grants no exemption from their existing blockers.
	if (!writes && input.op === 'probe' && !required) return { ok: true, active: false };
	const reply = q.out;
	if (writes !== 1 || !reply || typeof reply !== 'object' || Array.isArray(reply) || 'then' in reply ||
		(reply.unresolved !== undefined && !(Array.isArray(reply.unresolved) && reply.unresolved.every(x => typeof x === 'string'))) ||
		(reply.transferId !== undefined && !valid(reply.transferId)) || (reply.active !== undefined && typeof reply.active !== 'boolean')) throw failed(`${input.op} has no valid synchronous reply`);
	if (reply.ok !== true || reply.unresolved?.length) throw failed(reply.unresolved?.join('; ') || `${input.op} refused`);
	if (input.op === 'probe' && (typeof reply.active !== 'boolean' || (!reply.active && reply.transferId))) throw failed('unknown monitor state');
	if (input.op !== 'probe' && input.op !== 'abort' && (!valid(reply.transferId) || (input.transferId && reply.transferId !== input.transferId))) throw failed(`${input.op} missing or mismatched receipt`);
	if (input.op === 'abort' && (input.mode === 'rotate' || reply.transferId) && reply.transferId !== input.transferId) throw failed('mismatched abort');
	return reply;
}

export function monitorSource(pi: ExtensionAPI, mode: Mode, from: string) {
	const address = { mode, from };
	const probe = (required = false) => request(pi, { ...address, op: 'probe' }, required);
	return {
		probe,
		active: () => probe().active === true,
		prepare: (to?: string) => request(pi, { ...address, op: 'prepare', ...(to && { to }) }).transferId!,
		receipt: (to: string, transferId: string) => request(pi, { ...address, op: 'receipt', to, transferId }),
		abort(transferId: string, to?: string) {
			try {
				const reply = request(pi, { ...address, op: 'abort', transferId, ...(to && { to }) });
				if (to && !reply.transferId && probe(true).transferId) throw failed('abort did not restore custody');
			} catch (error) { return ` Transfer ${transferId} from ${from} may already be claimed. ${String(error)}`; }
		},
	};
}

export function claimMonitors(pi: ExtensionAPI, from: string, to: string, rotation?: string) {
	if (!to) throw failed('no destination');
	return request(pi, { op: 'claim', from, to, ...(rotation === undefined ? { mode: 'handover' } : { mode: 'rotate', transferId: rotation }) });
}

export const monitorLink = (text: string) => /^(monitor|loop):/.test(text) && valid(text.slice(text.indexOf(':') + 1));
export const keepMonitors = 'Monitor and loop ownership transfers through pi-todo-monitor. Check MonitorList and LoopList; never stop or replay transferred work, even if the handoff says otherwise.';
