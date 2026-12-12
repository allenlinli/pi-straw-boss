import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerLinkGuard } from '../src/pool/linkguard.ts';
import { waitIndexer } from '../src/pool/waitindex.ts';
import { snapshotOfBranch } from '../src/todo.ts';
import { World, type Agent } from './fakes.ts';

interface Namespace { v: number; ns: string; validate(value: unknown): string | undefined }

// The ledger hears only registrations emitted after it loads (CONTRACT §3).
function registrations(agent: Agent, since = 0) {
	return agent.emitted.slice(since).flatMap(([event, data]) => {
		const entry = data as Namespace;
		return event === 'todo:namespace' && entry.v === 1 && entry.ns === 'waitsOn' ? [entry] : [];
	});
}

for (const first of ['ledger', 'sb']) test(`todo waitsOn with ${first} first: only a known initial prefix opts into a whole list`, () => {
	const a = new World().agent({ id: 'main', pane: 'p1' });
	const since = first === 'ledger' ? 0 : a.emitted.length;
	if (first === 'sb') a.emit('todo:ready', { v: 1 });
	const heard = registrations(a, since);
	assert.equal(heard.length, 1, 'one waitsOn validator reaches the ledger');
	const { validate } = heard[0]!;
	for (const value of ['car:zz', '  car:817d7ebf1 later', 'todo:t_abcdefghij\nother:x', 'ticket:', 'train:bad', 'item:bad', 'release:app']) {
		const reason = validate(value);
		assert.ok(reason, value);
		for (const hint of ['car:<sha>', '7', '40', 'hex', 'train:', 'ticket:', 'release:', 'todo:', 'item:']) assert.ok(reason.includes(hint), reason);
	}
	for (const value of [
		' car:817D7EBF1\ttrain:2026-12-09-a item:p_abcdefghij todo:01a253b4#38 todo:t_abcdefghij ticket:org/repo#2 release:web/prod@1.2 ',
		'Wei Hung', 'CI', 'review: car:zz', 'after 817d7ebf1 2026-12-09-a', undefined, // cleared, completed or deleted
	]) assert.equal(validate(value), undefined, value ?? 'clearing a wait');
});

test('a child with the pool tool validates waits even without a pane; a plain pi outside Herdr stays inactive', () => {
	const w = new World();
	const child = w.agent({ id: 'worker', pane: '', outsideHerdr: true, env: { PI_SUBAGENT_ID: 'worker' } });
	assert.ok(child.tools.has('pool'));
	assert.ok(registrations(child)[0]?.validate('car:zz'));
	assert.deepEqual(registrations(w.agent({ id: 'plain', pane: '', outsideHerdr: true })), []);
});

test('no ledger or an older event bus needs no fallback writer', () => {
	registerLinkGuard(undefined);
	registerLinkGuard({ on: (_channel, handler) => { handler({ v: 1 }); return () => {}; } });
	const sent: string[] = [];
	registerLinkGuard({ emit: channel => sent.push(channel) });
	assert.deepEqual(sent, ['todo:namespace']);
	const a = new World().agent({ id: 'main', pane: 'p1' });
	const since = a.emitted.length;
	for (const data of [null, {}, { v: 2 }]) a.emit('todo:ready', data);
	assert.deepEqual(registrations(a, since), []);
});

test('old waits stay readable: infer whole heads and train codes in prose, never part of a broken list', () => {
	const tasks = ['Wei Hung', 'CI: 817D7EBF1 2026-12-09-a BUG-42', 'car:zz 817D7EBF1'].map((waitsOn, i) =>
		({ id: i + 1, subject: 'ship', status: 'pending', metadata: { waitsOn } }));
	const data = { v: 1, tasks, nextId: 4 };
	const snapshot = snapshotOfBranch([{ type: 'custom', customType: 'todo/v1', data }]);
	assert.deepEqual(snapshot, data);
	assert.deepEqual(waitIndexer()(snapshot), { waits: [{ id: 2, inferred: true, links: ['car:817d7ebf1', 'train:2026-12-09-a'] }] });
});
