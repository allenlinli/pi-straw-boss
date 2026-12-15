import type { Agent } from './fakes.ts';

export const transferId = '254e8f04-84f2-4af2-b1f7-3b256156cc64';
export interface Query { v: number; op: string; mode: string; from: string; to?: string; transferId?: string; out?: unknown }
/** Only the public, synchronous seam; no monitor state files, commands or prompts. */
export function monitor(a: Agent, answer: (q: Query) => unknown) {
	const calls: Query[] = [];
	a.on('todo-monitor:transfer', raw => {
		const q = raw as Query;
		calls.push({ ...q });
		q.out = answer(q);
	});
	return calls;
}
export const active = { ok: true, active: true };
export const adopted = { ok: true, transferId };
export const manual = { v: 1, nextId: 5, tasks: [
	{ id: 1, subject: 'one', status: 'pending', metadata: { waitsOn: 'ask about 01234567 after 2026-12-09-a' } },
	{ id: 2, subject: 'two', status: 'in_progress', metadata: { waitsOn: 'car:01234567' } },
	{ id: 3, subject: 'three', status: 'pending', metadata: { waitsOn: `monitor:${transferId}` } },
	{ id: 4, subject: 'four', status: 'completed', metadata: { waitsOn: 'ended' } },
] };
