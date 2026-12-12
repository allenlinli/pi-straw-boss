import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { bindOp, location, phase, step } from '@weihung1017/work-store/rules';
import { poolKey, readItem, storeOf } from '../src/pool/store.ts';
import { type Agent, World } from './fakes.ts';
import { fakeClock } from './fake-clock.ts';
import { attachLedger } from './ledger-fake.ts';
import { repos } from './topic-fixture.ts';

const DAY = 86_400_000, MIN = 60_000;
const iso = (at: number) => new Date(at).toISOString();
const text = (r: Awaited<ReturnType<Agent['call']>>) => r.result.content.map(c => c.text).join('');
async function rig(t: TestContext, binding = true) {
	const w = new World(), dir = w.stateDir, r = repos(), key = poolKey(r.sb).key, clock = fakeClock(), now = clock.now();
	t.after(async () => { await w.stopAll(); rmSync(r.root, { recursive: true, force: true }); });
	const store = storeOf(r.sb, 0);
	store.init({ root: r.sb });
	if (binding) store.setBinding({ source: 'linear', targets: ['APP'] });
	const m = w.agent({ id: 'poster', pane: 'wA:p1', tab: 'wA:t1', deps: { now: clock.now } });
	m.cwd = r.wt;
	const ledger = attachLedger(m, join(dir, 'moves'));
	await m.start(); await m.promote(); await m.run();
	const call = async (tool: string, params: Record<string, unknown>) => {
		const result = await m.call(tool, params);
		assert.equal(result.isError, false, text(result));
		return result.result.details as { items: string[]; movePath: string };
	};
	const calls: string[] = [];
	const bind = (id: string) => {
		const ticket = `APP-${calls.length}`;
		store.transactSteps(id, 'sync', [r => bindOp(r, { id: ticket, source: 'linear', target: 'APP', cache: { type: 'unstarted' } }, store.info()!, clock.now())]);
		return { ticket };
	};
	const listen = (reply: (id: string) => unknown = bind) => m.on('teamwork:create', value => {
		const req = value as { item: string; out?: unknown };
		calls.push(req.item);
		req.out = Promise.resolve().then(() => reply(req.item));
	});
	const get = (id: string) => readItem(dir, key, id)!;
	return { w, m, dir, project: r.sb, key, clock, now, ledger, store, call, calls, bind, listen, get };
}

for (const binding of [true, false]) test(`todo move follows TIME_BLOCK per member, preserving both identities and all waits (binding=${binding})`, async t => {
	const a = await rig(t, binding), offsets = [0, 10 * MIN, 30 * MIN, 45 * MIN, DAY - 1, DAY, DAY + 1, 25 * 60 * MIN];
	a.listen();
	await a.call('todo', { action: 'create', tasks: offsets.map((offset, i) => ({ subject: `todo ${i}`, metadata: { until: iso(a.now + offset), waitsOn: 'car:abcdef1' }, ...(i && { blockedBy: [1] }) })) });
	const ids = a.ledger.state.tasks.map(task => task.id);
	const { movePath } = await a.call('todo', { action: 'move', ids, to: 'pool' });
	const { items } = await a.call('pool', { action: 'post', move: movePath, waitsOn: ['ticket:APP-400'] });
	assert.equal(items.length, offsets.length);
	const expected: string[] = [];
	for (const [i, offset] of offsets.entries()) {
		const id = items[i]!, task = a.ledger.state.tasks[i]!, record = a.store.get(id)!;
		const dest = step(offset ? 'todo-blocked' : 'todo-ready', 'move', { now: a.now, until: a.now + offset, binding, byHand: true });
		assert.equal(task.status, 'deleted'); assert.equal(a.get(id).movedUid, task.uid); assert.equal(a.get(id).task.uid, task.uid);
		assert.equal(record.uid, id); assert.equal(phase(record, a.now), dest);
		assert.equal(location(phase(record, a.now)), record.remote ? 'ttt' : 'pool');
		assert.equal(record.local.until, offset ? iso(a.now + offset) : undefined);
		assert.deepEqual(record.local.waits, ['car:abcdef1', 'ticket:APP-400', ...(i ? [`item:${items[0]}`] : [])]);
		if (dest === 'ttt-blocked') expected.push(id);
	}
	assert.deepEqual(a.calls, expected);
	await a.m.fire('agent_end'); assert.deepEqual(a.calls, expected);
});

for (const path of ['post', 'wait']) test(`a long pool ${path} binds the parked record before returning`, async t => {
	const a = await rig(t);
	a.listen();
	const { items: [id] } = await a.call('pool', { action: 'post', what: 'park this', until: path === 'post' ? '24h' : '1h' });
	assert.ok(id);
	if (path === 'wait') await a.call('pool', { action: 'wait', item: id, until: '24h' });
	assert.deepEqual(a.calls, [id]);
	const record = a.store.get(id)!;
	assert.equal(record.remote?.id, 'APP-1'); assert.equal(phase(record, a.now), 'ttt-blocked');
	assert.equal(phase(record, a.now + DAY), 'ttt-open');
});
