import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { registerHost, controlsHost } from '../src/host/rotation.ts';
import { createThreads } from '../src/server/threads.ts';
import { threadReply } from '../src/server/threadsops.ts';
import { childEnded } from '../src/server/childtie.ts';
import { slotOf } from '../src/server/record.ts';
import type { Request } from '../src/server/socket.ts';
import type { Ask } from '../src/host.ts';
import { fakePi } from './host-fake.ts';
import { join } from 'node:path';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { HOST_STATE_KEY, setHostState } from '../src/host/state.ts';
import { loadRecord, recordPath } from '../src/roles.ts';
import type { HostAttempt, HostReceipt, RotationParticipants } from '../src/transfer/participants.ts';
import { World, type Agent } from './fakes.ts';
import { active, adopted, monitor, transferId, type Query } from './transfer-world.ts';

let w = new World();
afterEach(async () => {
	Reflect.deleteProperty(globalThis, HOST_STATE_KEY);
	await w.stopAll();
	w = new World();
});
const params = { reason: 'change of task', brief: { plan: 'No release', next: '#2 verify report' } };
const run = { id: 'kid-1', name: 'work', agent: 'worker', persistent: false, delivery: 'pending' as const };
const ctx = (a: Agent) => (a as unknown as { ctx: { sessionManager: SessionManager } }).ctx;
const blocked = async (a: Agent) => (await a.fireResult('tool_call', { toolName: 'write', input: {} }) as { block?: boolean } | undefined)?.block === true;
const told = (a: Agent) => a.sent.filter(m => m.customType === 'straw-boss-rotate');

async function fixture(options: { adapters?: { ask: Ask; load(a: Agent): ReturnType<typeof fakePi> }; monitor?: boolean; missing?: string; empty?: boolean; cancel?: boolean; children?: boolean; fail?: string; wake?: (a: Agent) => void; beforePrepare?: (a: Agent) => void } = {}) {
	setHostState({ state: 'active', from: 'test' });
	const events: string[] = [], ids = new Set<string>(), runs = options.empty ? [] : [run];
	const from = { id: 'first', file: join(w.stateDir, 'before_first.jsonl') };
	const to = { id: 'second', file: join(w.stateDir, 'after_second.jsonl') };
	function record(op: string, a: HostAttempt | HostReceipt) {
		assert.deepEqual(a.from, from);
		assert.deepEqual(a.runs, runs);
		if ('to' in a) assert.deepEqual(a.to, to);
		ids.add(a.transferId);
		events.push(op);
		if (op === options.fail) throw new Error(`lost ${op}`);
	}
	const rotation: RotationParticipants = {
		...(options.children !== false && { children: true }),
		host: {
			prepareHost(a) { record('host.prepare', a); return { bind(sm) { assert.equal(sm.getSessionFile(), to.file); events.push('host.bind'); } }; },
			abortHost(a) { record('host.abort', a); }, claimHost(a) { record('host.claim', a); }, activateHost(a) { record('host.activate', a); },
		},
		board: {
			async prepare(a) { record('board.prepare', a); options.beforePrepare?.(m); }, async abort(a) { record('board.abort', a); },
			async claim(a) { record('board.claim', a); }, async activate(a) { record('board.activate', a); },
		},
	};
	function make(address: typeof from) {
		const a = w.agent({ id: address.id, pane: 'wA:p1', tab: 'wA:t1', deps: options.adapters ? { ask: options.adapters.ask } : { rotation, ask: async () => ({ ok: true, watches: [] }) } });
		a.file = address.file;
		if (options.missing !== 'monitor') monitor(a, q => {
			if (q.op === 'probe') return options.monitor ? active : { ok: true, active: false };
			events.push(`monitor.${q.op}`);
			if (q.transferId) ids.add(q.transferId);
			if (q.op === 'claim') options.wake?.(a);
			return options.fail === `monitor.${q.op}` ? { ok: true } : adopted;
		});
		for (const service of ['todo-ledger', 'maestro']) if (options.missing !== service) a.on(`${service}:transfer`, raw => {
			const q = raw as Query, op = `${service}.${q.op}`, ledger = service === 'todo-ledger';
			assert.equal(q.v, 1); assert.equal(q.mode, 'rotate');
			assert.equal(q.from, ledger ? from.id : from.file);
			assert.equal(q.to, a.id === to.id ? ledger ? to.id : to.file : undefined);
			if (q.op !== 'probe') { ids.add(q.transferId!); events.push(op); }
			if (options.fail === `${op}.refused`) { q.out = { ok: false, reason: 'refused' }; return; }
			const bind = (sm: SessionManager) => {
				events.push(`${service}.bind`);
				if (ledger) { assert.equal(sm.getBranch().length, 0); sm.appendCustomEntry('todo/v1', { v: 1, nextId: 1, tasks: [] }); }
				if (`${service}.bind` === options.fail) throw new Error('bind failed');
			};
			q.out = { ok: true, ...(ledger ? { count: op === options.fail ? 1 : 0, transferId: q.transferId } : { runs: op === options.fail ? [{ ...run, id: 'wrong' }] : runs }), ...(q.op === 'prepare' && { bind }) };
		});
		return a;
	}
	const m = make(from);
	const source = options.adapters?.load(m);
	await m.start(); await source?.emit('session_start'); await m.promote();
	let next: Agent | undefined, early = false, frozen = false, late: unknown;
	Object.assign(ctx(m), {
		waitForIdle: async () => {},
		newSession: async ({ setup }: { setup(sm: SessionManager): Promise<void> }) => {
			frozen = await blocked(m);
			if (options.cancel) return { cancelled: true };
			late = await m.fireResult('input', { text: 'Stop and read this first', source: 'interactive' });
			await m.stop('new');
			await source?.emit('session_shutdown', { reason: 'new', targetSessionFile: to.file });
			const n = next = make(to), destination = options.adapters?.load(n);
			const sm = Object.assign(ctx(n).sessionManager, {
				getHeader: () => ({ id: to.id, parentSession: from.file }),
				appendCustomEntry: (customType: string, data: unknown) => void n.entries.push({ customType, data }),
			});
			await setup(sm);
			await n.fire('session_start', { reason: 'new', previousSessionFile: from.file });
			await destination?.emit('session_start', { reason: 'new', previousSessionFile: from.file });
			await w.quiet(); early = await blocked(n);
			await n.fire('resources_discover', { reason: 'startup' }); await w.quiet();
			return { cancelled: false };
		},
	});
	return { m, from, to, events, ids, make, mark: () => loadRecord(recordPath(w.stateDir, from.file))?.handedOver,
		async rotate() {
			await m.tool('boss_rotate', params);
			await m.commands.get('sb-rotate')!.handler(String(m.userSent.at(-1)!.content).split(' ')[1]!, ctx(m));
			await w.quiet(); return { next: next!, early, frozen, late };
		} };
}

test('the entry binds its own host and board on both loads, not the main extension API', async t => {
	const dir = join(slotOf(w.stateDir, {}).dir, 'threads');
	const threads = createThreads({ dir, now: Date.now, ended: childEnded, timer: () => () => {} });
	const stop = threads.start(), runtime = Symbol.for('pi-subagents/runtime'), rotation = Symbol.for('pi-straw-boss/host-rotation/v1');
	const row = { ...run, sessionFile: join(w.stateDir, 'child.jsonl'), launchScriptFile: join(w.stateDir, 'artifacts', 'first', 'subagent-scripts', 'work-kid-1.sh'), lifecycle: { delivery: 'pending' } };
	Reflect.set(globalThis, runtime, { runningSubagents: new Map([[run.id, row]]) });
	t.after(() => { stop(); Reflect.deleteProperty(globalThis, runtime); Reflect.deleteProperty(globalThis, rotation); });
	const operations: unknown[] = [];
	const f = await fixture({ adapters: {
		async ask(q) {
			if (q.cmd !== 'thread-board') return { ok: true, watches: [] };
			const reply = await threadReply(threads, q as Request, w.stateDir);
			assert.ok(reply); operations.push(reply.op); return reply;
		},
		load(a) {
			const host = fakePi('standalone host entry');
			Object.assign(ctx(a).sessionManager, { getSessionDir: () => w.stateDir });
			Object.assign(host.ctx, { sessionManager: ctx(a).sessionManager });
			if (a.id === 'first') a.transcript.push({ type: 'message', message: { role: 'toolResult', toolName: 'subagent', details: row } });
			registerHost(host.pi, { busy: () => false, send: host.pi.sendMessage, resume() {}, moveKept() {} });
			return host;
		},
	} });
	const { next } = await f.rotate();
	assert.deepEqual(operations, ['prepare', 'claim', 'activate']);
	assert.equal(controlsHost(ctx(f.m).sessionManager), false);
	assert.equal(controlsHost(ctx(next).sessionManager), true);
	assert.equal(told(next).length, 1);
});

test('a parked child blocks rotation even if no process remains', async () => {
	const { m } = await fixture({ empty: true });
	const dir = join(w.stateDir, 'artifacts', m.id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'straw-boss-park.json'), JSON.stringify({ parked: [{ name: 'work', session: '/example/run' }] }));
	await assert.rejects(m.tool('boss_rotate', params), /parked work/);
	assert.equal(m.userSent.length, 0);
});

test('rotation advice answers only for the current eligible main, without starting a turn or transfer', async () => {
	const { m, events, rotate } = await fixture();
	const advice = (a: Agent, sessionId = a.id) => {
		const answers: boolean[] = [];
		a.emit('straw-boss:rotation-advisory', { v: 1, sessionId, reply: (ok: boolean) => answers.push(ok) });
		return answers;
	};
	assert.deepEqual(advice(m), [true]);
	assert.ok(!advice(m, 'unrelated').includes(true));
	assert.deepEqual(events, []); assert.equal(m.userSent.length, 0);
	const { next } = await rotate();
	assert.ok(!advice(m).includes(true)); assert.deepEqual(advice(next), [true]);
});

for (const withMonitor of [true, false]) test(`one attempt fences early tools and activates only after all receipts (monitor ${withMonitor})`, async () => {
	const f = await fixture({ monitor: withMonitor });
	const { next, early, frozen, late } = await f.rotate();
	assert.equal(frozen, true); assert.equal(early, true); assert.deepEqual(late, { action: 'handled' });
	assert.equal(await blocked(next), false); assert.equal(await blocked(f.m), true);
	assert.equal(f.ids.size, 1);
	assert.match([...f.ids][0]!, withMonitor ? new RegExp(`^${transferId}$`) : /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
	const before = (first: string, second: string) => assert.ok(f.events.includes(first) && f.events.indexOf(first) < f.events.indexOf(second), `${first} before ${second}: ${f.events}`);
	before('maestro.prepare', 'host.prepare'); before('todo-ledger.bind', 'host.bind'); before('todo-ledger.bind', 'maestro.bind');
	for (const op of ['host.claim', 'board.claim', 'maestro.receipt', 'todo-ledger.receipt']) before(op, withMonitor ? 'monitor.claim' : 'board.activate');
	before('maestro.activate', 'host.activate');
	assert.equal(f.mark()?.to, f.to.id);
	assert.equal(told(next).length, 1); assert.match(told(next)[0]!.content, /already restored/i);
	assert.doesNotMatch(told(next)[0]!.content, /"action":"import"/);
	assert.ok(JSON.stringify([next.sent, next.userSent]).includes('Stop and read this first'));
	await next.fire('turn_start'); assert.equal(told(next).length, 1);
});

for (const missing of ['maestro', 'monitor', 'todo-ledger']) test(`active host with zero runs still requires ${missing}`, async () => {
	const f = await fixture({ empty: true, missing });
	await assert.rejects(f.m.tool('boss_rotate', params), /transfer|rotation/i);
	assert.deepEqual(f.events, []);
});

test('no eligibility from Maestro alone', async () => {
	const f = await fixture({ children: false });
	await assert.rejects(f.m.tool('boss_rotate', params), /child|subagent/i);
});

test('before disposal: withdraw all prepared participants, Maestro before host, then release the old main', async () => {
	const f = await fixture({ monitor: true, cancel: true });
	await f.rotate();
	assert.deepEqual(f.events.filter(e => e.endsWith('.abort')).sort(), ['board.abort','host.abort','maestro.abort','monitor.abort','todo-ledger.abort']);
	assert.ok(f.events.indexOf('maestro.abort') < f.events.indexOf('host.abort'));
	assert.ok(f.events.indexOf('todo-ledger.abort') < f.events.indexOf('monitor.abort'));
	assert.equal(await blocked(f.m), false); assert.equal(f.mark(), undefined);
});

test('a refused ledger withdrawal keeps monitor delivery frozen until the same source retries', async () => {
	const o = { monitor: true, cancel: true, fail: 'todo-ledger.abort.refused' }, f = await fixture(o);
	await f.rotate();
	assert.equal(await blocked(f.m), true);
	assert.ok(!f.events.includes('monitor.abort'));
	o.fail = '';
	await f.m.commands.get('sb-rotate')!.handler('retry', ctx(f.m)); await w.quiet();
	assert.equal(await blocked(f.m), false);
	assert.deepEqual(f.events.filter(e => ['todo-ledger.abort', 'monitor.abort'].includes(e)), ['todo-ledger.abort', 'todo-ledger.abort', 'monitor.abort']);
});

for (const fail of ['maestro.claim','todo-ledger.claim','todo-ledger.receipt','board.claim','monitor.claim','board.activate','host.activate']) test(`after disposal: ${fail} fails closed, same attempt retries without another prompt`, async () => {
	const o = { monitor: true, fail }, f = await fixture(o);
	const { next } = await f.rotate();
	assert.equal(await blocked(next), true); assert.equal(f.mark(), undefined);
	assert.ok(!f.events.some(e => e.endsWith('.abort')));
	if (fail.startsWith('todo-ledger.')) assert.ok(!f.events.includes('monitor.claim'));
	if (fail.endsWith('.claim') || fail.endsWith('.receipt')) assert.ok(!f.events.some(e => e.endsWith('.activate')));
	assert.match(next.notices.map(n => n.text).join(' '), /recovery/i);
	o.fail = '';
	await next.commands.get('sb-rotate')!.handler('retry', ctx(next)); await w.quiet();
	assert.equal(await blocked(next), false); assert.equal(f.mark()?.to, f.to.id);
	assert.equal(told(next).length, 1); assert.deepEqual([...f.ids], [transferId]);
});

test('a monitor wake racing activation cannot reach the model before a late user message and pickup instructions', async () => {
	let wake: Promise<void> | undefined, observed: string[] = [];
	const f = await fixture({ monitor: true, wake: a => {
		a.idle = false;
		wake = a.fire('before_agent_start', { messageType: 'custom', message: { role: 'custom', customType: 'monitor' }, systemPromptOptions: { sections: {} } }).then(() => { observed = a.sent.map(m => m.content); });
	} });
	await f.rotate(); await wake;
	assert.match(JSON.stringify(observed), /Stop and read this first.*already restored/);
});

test('a wake during failed activation is stopped before the model and retry sends the held user input once', async () => {
	let wake: Promise<void> | undefined;
	const o = { monitor: true, fail: 'host.activate', wake: (a: Agent) => {
		if (wake) return;
		a.idle = false;
		wake = a.fire('before_agent_start', { messageType: 'custom', message: { role: 'custom', customType: 'monitor' }, systemPromptOptions: { sections: {} } });
	} };
	const f = await fixture(o), { next } = await f.rotate(); await wake;
	assert.equal(next.aborted, 1); assert.equal(await blocked(next), true);
	next.idle = true; o.fail = '';
	await next.commands.get('sb-rotate')!.handler('retry', ctx(next));
	assert.equal(told(next).length, 1); assert.equal(next.userSent.length, 1);
});

test('a retry during a streaming turn waits for settlement; it never parks user input behind that turn without a wake', async () => {
	const o = { fail: 'board.claim' }, f = await fixture(o);
	const { next } = await f.rotate();
	o.fail = '';
	next.idle = false;
	await next.fire('turn_start');
	await next.commands.get('sb-rotate')!.handler('retry', ctx(next));
	assert.equal(await blocked(next), true);
	assert.equal(told(next).length, 0);
	next.idle = true;
	await next.fire('agent_settled', { aborted: false });
	await dispatchDeferred(next);
	assert.equal(await blocked(next), false);
	assert.match(JSON.stringify(next.userSent), /Stop and read this first/);
	assert.equal(told(next).length, 1);
});

/** Pi defers extension commands raised inside agent_settled until all its handlers have returned. */
async function dispatchDeferred(a: Agent) {
	const command = a.userSent.shift();
	assert.equal(command?.options?.expandPromptTemplates, true);
	assert.match(String(command?.content), /^\/sb-rotate retry [\da-f-]+$/);
	await a.commands.get('sb-rotate')!.handler(String(command!.content).slice('/sb-rotate '.length), ctx(a));
}

test('Pi settle FIFO cannot put an activation wake ahead of held input and pickup', async () => {
	let emitting = false, duringSettle = false, wake: Promise<void> | undefined, seen = '';
	const o = { monitor: true, fail: 'board.claim', wake: (a: Agent) => {
		if (emitting) { duringSettle = true; return; }
		a.idle = false;
		wake = a.fire('before_agent_start', { messageType: 'custom', message: { role: 'custom', customType: 'monitor' }, systemPromptOptions: { sections: {} } }).then(() => { seen = JSON.stringify(a.sent); });
	} };
	const f = await fixture(o), { next } = await f.rotate();
	o.fail = ''; next.idle = false;
	await next.commands.get('sb-rotate')!.handler('retry', ctx(next));
	next.idle = true; emitting = true;
	await next.fire('agent_settled', { aborted: false });
	emitting = false;
	assert.equal(duringSettle, false);
	await dispatchDeferred(next); await wake;
	assert.match(seen, /Stop and read this first.*already restored/);
});

test('cancelling the streaming turn leaves a visible retry instruction and no queued command', async () => {
	const f = await fixture({ fail: 'board.claim' }), { next } = await f.rotate();
	next.idle = false;
	await next.commands.get('sb-rotate')!.handler('retry', ctx(next));
	next.idle = true; next.notices.length = 0;
	await next.fire('agent_settled', { aborted: true });
	assert.equal(next.userSent.length, 0);
	assert.match(JSON.stringify(next.notices), /cancelled.*sb-rotate retry/);
});

test('the first run after a failed claim takes the held input before the first model request', async () => {
	const o = { fail: 'board.claim' }, f = await fixture(o);
	const { next } = await f.rotate();
	next.idle = false;
	const wake = { messageType: 'custom', message: { role: 'custom', customType: 'monitor' }, systemPromptOptions: { sections: {} } };
	o.fail = '';
	await next.fire('before_agent_start', wake);
	assert.equal(await blocked(next), false);
	assert.match(JSON.stringify(next.sent), /Stop and read this first.*already restored/);
});

test('a claimed monitor keeps its notices pending until the same recipient has accepted the held input', async () => {
	const o = { monitor: true, fail: 'board.activate' }, f = await fixture(o);
	const { next } = await f.rotate();
	const deferred = (sessionId: string) => {
		const q = { v: 1, sessionId, defer: false };
		next.emit('todo-monitor:before-delivery', q);
		return q.defer;
	};
	const pending = [f.events.includes('monitor.claim'), deferred('unrelated'), deferred(next.id), next.userSent.length];
	o.fail = '';
	await next.commands.get('sb-rotate')!.handler('retry', ctx(next));
	assert.deepEqual(pending, [true, false, true, 0]);
	assert.match(JSON.stringify(next.userSent), /Stop and read this first/);
	assert.equal(deferred(next.id), false);
});

test('a failed source retirement write cannot replay held input on retry', async () => {
	const o = { fail: 'board.activate' }, f = await fixture(o);
	const { next } = await f.rotate();
	const path = join(w.stateDir, 'rotation-recovery', createHash('sha256').update(f.from.file).digest('hex') + '.json');
	const retry = () => next.commands.get('sb-rotate')!.handler('retry', ctx(next));
	o.fail = '';
	renameSync(path, path + '.saved'); mkdirSync(path);
	try {
		await retry();
		assert.equal(await blocked(next), true);
		assert.match(JSON.stringify(next.notices), /rename|EISDIR|EPERM/);
	} finally {
		rmdirSync(path); renameSync(path + '.saved', path);
	}
	await next.fireResult('input', { text: 'And then this', source: 'interactive' });
	await retry();
	assert.equal(await blocked(next), false);
	assert.deepEqual(next.userSent.map(m => m.content), [[{ type: 'text', text: 'Stop and read this first' }], [{ type: 'text', text: 'And then this' }]]);
});

test('only persisted setup and exact acceptance remove the destination denial; the retired main identifies its successor', async () => {
	const f = await fixture(), { next } = await f.rotate();
	const dir = join(w.stateDir, 'rotation-recovery');
	const journal = (rows: unknown[]) => writeFileSync(f.to.file, [{ type: 'session', id: f.to.id, parentSession: f.from.file }, ...rows].map(r => JSON.stringify(r)).join('\n'));
	const entries = next.entries.map(e => ({ ...e, type: 'custom' }));
	journal(entries.filter(e => !(e.data as { acceptedRotation?: string })?.acceptedRotation));
	await next.fire('message_end', { message: { role: 'custom', content: 'early notice' } }); assert.equal(readdirSync(dir).length, 2);
	journal(entries);
	await next.fire('agent_settled');
	const remaining = readdirSync(dir); assert.equal(remaining.length, 1);
	assert.match(readFileSync(join(dir, remaining[0]!), 'utf8'), /Last confirmed owner: second/);
});

test('after an interrupted runtime, no live retry is advertised and input is not quietly swallowed', async () => {
	const o = { fail: 'host.activate' }, f = await fixture(o);
	const { next } = await f.rotate();
	await next.fire('session_shutdown', { reason: 'reload' }); next.notices.length = 0;
	await next.fire('session_start', { reason: 'reload' }); await next.fire('resources_discover');
	assert.equal(await blocked(next), true);
	assert.doesNotMatch(JSON.stringify(next.notices), /sb-rotate retry/);
	assert.match(JSON.stringify(next.notices), /1 held input.*not sent/);
	assert.notDeepEqual(await next.fireResult('input', { text: 'hello', source: 'interactive' }), { action: 'handled' });
});

test('a monitor abort without the exact UUID leaves the source fenced until retry', async () => {
	const o = { monitor: true, cancel: true, fail: 'monitor.abort' }, f = await fixture(o);
	await f.rotate(); assert.equal(await blocked(f.m), true);
	assert.deepEqual(await f.m.fireResult('session_before_switch', { reason: 'new' }), { cancel: true });
	o.fail = '';
	await f.m.commands.get('sb-rotate')!.handler('retry', ctx(f.m));
	assert.equal(await blocked(f.m), false);
	assert.equal(f.events.filter(e => e === 'board.abort').length, 1);
});

for (const fail of ['host.prepare', 'maestro.prepare.refused', 'todo-ledger.prepare.refused', 'board.prepare']) test(`prepare refusal at ${fail} does not assign a successor`, async () => {
	const f = await fixture({ monitor: true, fail });
	assert.equal((await f.rotate()).next, undefined);
	assert.ok(f.events.includes('monitor.abort'));
	assert.equal(f.events.includes('host.abort'), fail === 'board.prepare');
	assert.equal(await blocked(f.m), false);
});

test('a pending input discovered after async board preparation vetoes replacement', async () => {
	const f = await fixture({ beforePrepare: m => { m.pending = true; } });
	assert.equal((await f.rotate()).next, undefined);
	assert.ok(f.events.includes('host.abort'));
	assert.equal(await blocked(f.m), false);
});

test('a failed bind cannot fall through to legacy and an empty journal on restart does not free either main', async () => {
	const f = await fixture({ fail: 'todo-ledger.bind' });
	const { next } = await f.rotate();
	assert.equal(await blocked(next), true); assert.equal(f.mark(), undefined);
	assert.ok(!f.events.includes('host.activate'));
	await next.stop();
	for (const address of [f.to, f.from]) {
		const again = f.make(address); await again.start(); await again.fire('resources_discover');
		assert.equal(await blocked(again), true); await again.stop();
	}
	assert.ok(!f.events.some(e => e.endsWith('.abort')));
});
