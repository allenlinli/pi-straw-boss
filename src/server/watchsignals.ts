import type { Reply } from './socket.ts';

interface Reading {
	mark?: string; state?: string; asking?: boolean; finished?: boolean;
	train?: { status: string; step?: string; failed?: boolean };
	subs?: { name: string; mark: string }[];
	mains?: { handle: string; state: string }[];
	units?: { unit: string; state: string }[];
	monitors?: ({ id: string; status: string; exit?: number } | string)[];
	waits?: { id: string }[];
}
export interface Signals { alerts: string[]; waits: string[]; running: string[]; children: string[] }
const needs = new Set(['waiting', 'asking', 'blocked', 'stalled', 'idle', 'offline', 'gone', 'done', 'finished', 'failed', 'error', 'dead', 'stopped']);

/** Compare edges, not levels: ticking a todo while a completed monitor remains visible is progress. */
export function signals(r: Reply, idleMs?: number): Signals {
	const u = (r.unit ?? {}) as Reading, alerts: string[] = [], running: string[] = [];
	function add(key: string, state?: string) {
		if (state && needs.has(state) && !(idleMs && state === 'idle')) alerts.push(`${key}:${state}`);
	}
	add('unit', u.mark ?? u.state);
	if (u.asking) alerts.push('asking');
	if (u.finished) alerts.push('finished');
	for (const m of u.mains ?? []) add(m.handle, m.state);
	for (const m of u.units ?? []) add(m.unit, m.state);
	const children: string[] = [];
	for (const child of u.subs ?? []) {
		if (child.mark === 'done' || child.mark === 'finished') continue;
		children.push(child.name); add(`child:${child.name}`, child.mark);
	}
	for (const m of u.monitors ?? []) {
		if (typeof m === 'string') { if (/\b(done|error|failed|stale|stopped|exit)\b/.test(m)) alerts.push(m); }
		else if (m.status === 'running' && m.exit === undefined) running.push(m.id);
		else alerts.push(`monitor:${m.id}:${m.status}:${m.exit ?? ''}`);
	}
	const t = u.train;
	if (t && (t.failed || ['ended', 'stale', 'stopped', 'failed'].includes(t.status) || /\bfailed$/.test(t.step ?? ''))) alerts.push(`train:${t.status}:${t.step}`);
	const waits = (r.waits ?? u.waits ?? []) as { id: string }[];
	return { alerts, running, waits: waits.map(w => w.id), children };
}
export function actionable(state: string, before: Signals | undefined, after: Signals): boolean {
	return needs.has(state) && state !== 'waiting' || state === 'expired' || after.alerts.some(a => !before?.alerts.includes(a)) ||
		!!before && (before.children.length > 0 && !after.children.length || before.running.some(id => !after.running.includes(id)) || before.waits.some(id => !after.waits.includes(id)));
}
