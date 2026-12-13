import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { bindOp } from '@weihung1017/work-store/rules';
import { poolHeadlines, type PoolWire } from '../src/link/pool.ts';
import { createPoolLink } from '../src/pool/away.ts';
import { AUTO_AFTER_MS, autoLook, type PlaceDeps } from '../src/pool/place.ts';
import { claimItem, poolKey, postItem, readItem, storeOf } from '../src/pool/store.ts';
import { pullOp } from '../src/server/poolpull.ts';
import { fakeClock } from './fake-clock.ts';
import { World } from './fakes.ts';
import { attachLedger } from './ledger-fake.ts';
import { repos } from './topic-fixture.ts';

const DAY = 86_400_000;
const peer = { team: '0f'.repeat(16), device: 'd'.repeat(26), label: 'box', short: 'dddddd', attended: false, poolOk: true };
const noWrite = { refusal: 'ttt create (exit 3): Issue not created: User not found' };

async function rig(t: TestContext) {
	const w = new World(), dir = w.stateDir, r = repos(), key = poolKey(r.sb).key, clock = fakeClock();
	t.after(async () => { await w.stopAll(); rmSync(r.root, { recursive: true, force: true }); });
	const store = storeOf(r.sb, 0);
	store.init({ root: r.sb }); store.setBinding({ source: 'linear', targets: ['APP'] });
	const m = w.agent({ id: 'poster', pane: 'wA:p1', tab: 'wA:t1', deps: { now: clock.now } });
	m.cwd = r.wt;
	attachLedger(m, join(dir, 'moves'));
	await m.start(); await m.promote(); await m.run();
	const get = (id: string) => readItem(dir, key, id)!;
	const stays = (id: string) => {
		const it = get(id);
		assert.deepEqual([it.state, it.claim, it.away, store.get(id)?.local.holder], ['open', undefined, undefined, undefined]);
		assert.ok(!it.history.some(h => h.what === 'pushed'));
	};
	const listen = (reply: (item: string) => unknown) => m.on('teamwork:create', raw => {
		const req = raw as { item: string; out?: unknown };
		req.out = Promise.resolve(reply(req.item));
	});
	const park = async (auto: boolean, outcome: 'missing bind' | 'timeout' | 'no write' | 'bound') => {
		let item = '';
		const off = listen(id => {
			item = id;
			if (outcome === 'timeout') return { refusal: 'ttt create did not finish within 180 s.' };
			if (outcome === 'no write') return noWrite;
			const ticket = 'APP-1';
			if (outcome === 'bound') store.transactSteps(id, 'sync', [rec => bindOp(rec, { id: ticket, source: 'linear', target: 'APP', cache: { type: 'unstarted' } }, store.info()!, clock.now())]);
			return { ticket };
		});
		const post = await m.call('pool', { action: 'post', what: outcome, until: '24h', ...(auto && { device: 'auto' }) });
		off();
		assert.ok(item); assert.equal(post.isError, outcome !== 'bound');
		assert.equal(get(item).source?.id, outcome === 'bound' ? 'APP-1' : undefined);
		assert.equal(!!get(item).promotion?.pending, outcome === 'missing bind' || outcome === 'timeout');
		return item;
	};
	const sent: PoolWire[] = [], logs: string[] = [], told: string[] = [];
	const place: PlaceDeps = { stateDir: dir, now: clock.now, self: () => 'home', attended: () => true, teamProject: () => r.sb,
		targets: () => [{ ...peer, cap: { points: 0, budget: 6, load1: 0, cores: 8, at: clock.now() } }],
		send: async (_, __, message) => { sent.push(message); }, log: event => logs.push(event) };
	const pull = (item: string) => createPoolLink({ stateDir: dir, now: clock.now, project: () => r.sb, log: () => {},
		tell: (_, text) => told.push(text), pullRefusal: () => undefined,
	}).take({ team: peer.team, from: peer.device, fromLabel: peer.label, fromAttended: false, level: 'dispatch', message: { op: 'pull', item, pushId: '1'.repeat(32) } });
	return { dir, project: r.sb, key, store, m, clock, get, stays, listen, park, place, pull, sent, logs, told };
}

test('auto skips unconfirmed creation at expiry + 5 minutes and on later looks; a definite no-write still goes', async t => {
	const a = await rig(t), pending = await a.park(true, 'missing bind'), bound = await a.park(true, 'bound'), free = await a.park(true, 'no write');
	const attempt = a.store.get(pending)!.ext!.sb!.promoting;
	a.clock.advance(DAY + AUTO_AFTER_MS - 1);
	assert.equal(await autoLook(a.place), 0);
	for (const step of [1, DAY]) {
		a.clock.advance(step);
		await autoLook(a.place);
		assert.deepEqual(a.sent.map(m => [m.op, m.item]), [['push', free]]);
		assert.deepEqual(a.logs, ['pool-auto'], 'pending work is not a failed send every minute');
		a.stays(pending); a.stays(bound);
		assert.equal(a.store.get(pending)?.ext?.sb?.promoting, attempt);
	}
});

test('a fresh link after a create timeout refuses the pull without changing visibility or local claim rules', async t => {
	const a = await rig(t), pending = await a.park(false, 'timeout'), bound = await a.park(false, 'bound'), free = await a.park(false, 'no write');
	for (let i = 0; i < 2; i++) {
		a.clock.advance(DAY);
		assert.deepEqual(a.pull(pending), [{ op: 'refuse', item: pending, pushId: '1'.repeat(32), why: 'item is not available for transfer' }]);
		assert.equal(a.pull(bound)[0]?.op, 'refuse');
		a.stays(pending); a.stays(bound);
		assert.equal(a.get(pending).promotion?.pending, true);
	}
	const [push] = a.pull(free);
	assert.ok(push?.op === 'push' && push.approvedPull);
	const items = [a.get(pending), a.get(bound)];
	assert.deepEqual(poolHeadlines(items, 'status'), { count: 1 });
	assert.deepEqual(poolHeadlines(items, 'dispatch').items?.map(it => it.what), ['timeout']);
	assert.ok('item' in claimItem(a.dir, a.key, pending, { by: 'local', now: a.clock.now() }));
	assert.equal(a.get(pending).promotion?.pending, true);
});

test('a prior directed request cannot be approved mid-create; the poster can approve after a definite no-write', async t => {
	const a = await rig(t), now = a.clock.now();
	const { id } = postItem(a.dir, { project: a.project, by: `session:${a.m.id}`, now, task: { subject: 'directed' }, for: { session: 'other', until: now + DAY * 2 } });
	assert.deepEqual(a.pull(id), []); assert.equal(a.told.length, 1);
	const holder = { resolveTeammate: () => ({ ok: true as const, ...peer, id: peer.device }), capsFor: () => ['pool.list'], sendPool: async () => {}, dispatchPeer: () => true };
	const approve = () => pullOp(holder, a.place, { from: a.m.id, device: peer.device, item: id, approve: true });
	const start = Promise.withResolvers<string>(), reply = Promise.withResolvers<typeof noWrite>();
	a.listen(item => { start.resolve(item); return reply.promise; });
	const wait = a.m.call('pool', { action: 'wait', item: id, until: '24h' });
	try {
		assert.equal(await Promise.race([start.promise, wait]), id);
		a.clock.advance(DAY);
		assert.equal(a.get(id).promotion?.pending, true);
		await assert.rejects(approve(), /ticket creation is unconfirmed/);
		assert.equal(a.sent.length, 0); a.stays(id);
	} finally { reply.resolve(noWrite); await wait; }
	assert.equal(a.get(id).promotion?.pending, undefined);
	assert.equal((await approve()).ok, true);
	assert.equal(a.sent.length, 1);
	assert.ok(a.sent[0]?.op === 'push' && a.sent[0].approvedPull);
});

test('auto rechecks the record when creation starts after selection but before reservation', async t => {
	const a = await rig(t);
	const { id } = postItem(a.dir, { project: a.project, by: 'session:poster', now: a.clock.now(), task: { subject: 'late attempt' }, device: { to: 'auto' } });
	a.clock.advance(AUTO_AFTER_MS);
	const n = await autoLook({ ...a.place, teamProject: () => {
		a.store.transact(id, 'pool', r => { r.ext!.sb!.promoting = 'late'; return r; });
		return a.project;
	} });
	assert.equal(a.get(id).promotion?.pending, true);
	assert.equal(n, 0); assert.deepEqual(a.sent, []); a.stays(id);
});
