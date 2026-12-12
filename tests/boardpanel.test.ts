import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { WorkRecord } from '@weihung1017/work-store';
import { bindOp, releaseOp, reopenOp } from '@weihung1017/work-store/rules';
import { boardCommand } from '../src/boardcmd.ts';
import { boardSeam } from '../src/boardview.ts';
import { claimItem, poolKey, postItem, storeOf } from '../src/pool/store.ts';
import { bossPool } from '../src/pool/boss.ts';
import { poolText } from '../src/pool/view.ts';
import { observeWaits } from '../src/pool/waitstore.ts';

const now = Date.parse('2026-12-12T12:00:00Z');
function panel() {
	const root = mkdtempSync(join(tmpdir(), 'boardpanel-')), dir = join(root, 'board');
	const post = (project: string, waitsOn: string[] = [], until?: number) => postItem(root, { project, waitsOn, until, now, by: 'boss', task: { subject: 'Review', metadata: { ticket: 'EX-99' } } });
	const rows = () => boardSeam({ dir, now: () => now }).pool()!;
	const text = (at = now) => boardCommand({ dir, now: at, net: { sessions: [], ps: [] } });
	return { root, post, rows, text };
}

test('binding keeps one uid; live states beat saved results only within their own project', () => {
	const { root, post, rows, text } = panel();
	const dep = post(root), item = `item:${dep.id}`, ticket = 'ticket:EX-4';
	const wait = post(root, [item, ticket]), other = post(join(root, 'other'), [ticket]);
	assert.ok(rows().every(r => !('ticket' in r) && !('blockedUntil' in r)));
	const store = storeOf(dep.project);
	store.setBinding({ source: 'linear', targets: ['EX'] });
	store.transact(dep.id, 'sync', r => bindOp(r, { source: 'linear', target: 'EX', id: 'EX-4', cache: { type: 'unstarted', assignee: 'not-for-display' } }, store.info()!, now) as WorkRecord);
	const bound = rows().filter(r => r.id === dep.id);
	assert.equal(bound.length, 1); assert.equal(bound[0]!.ticket, 'EX-4');
	assert.ok(!JSON.stringify(bound).includes('not-for-display')); assert.ok(text().includes('EX-4'));
	store.transact(dep.id, 'sync', r => releaseOp(r, { now, why: 'closed', outcome: 'done' }) as WorkRecord);
	const row = (id: string) => rows().find(r => r.id === id)!;
	assert.equal(row(wait.id).after, 1);
	assert.deepEqual(row(wait.id).waitsOn, [item, ticket].map(link => ({ link, state: 'landed', blocking: false })));
	assert.deepEqual(row(other.id).waitsOn, [{ link: ticket, state: 'open', blocking: true }]);
	assert.ok(text().includes(`${wait.id} open`));
	observeWaits(wait, new Map([[item, 'landed'], [ticket, 'landed']]), now);
	store.transact(dep.id, 'sync', r => reopenOp(r, now + 1) as WorkRecord);
	// The store resolves reopened items but only ended tickets. Match the claim rule's saved fallback.
	const live = store.linkStates();
	assert.equal(live(item), 'open'); assert.equal(live(ticket), undefined);
	assert.deepEqual(row(wait.id).waitsOn, [
		{ link: item, state: 'open', blocking: true }, { link: ticket, state: 'landed', blocking: false },
	]);
	assert.ok(text().includes(`${wait.id} blocked · 1/2 links blocking`));
	observeWaits(wait, new Map([[ticket, 'open']]), now + 2);
	assert.ok(text().includes(`${wait.id} blocked · 2/2 links blocking`));
});

test('non-item waits block independently of the clock, with only landed counted as clear', () => {
	const { root, post, rows, text } = panel();
	const links = ['car:817d7ebf1', 'train:2026-12-09-a', 'release:api/prod@1.65', 'todo:t_abcdefghij'];
	const it = post(root, links, now + 1000);
	observeWaits(it, new Map([[links[0]!, 'returned'], [links[1]!, 'dropped'], [links[2]!, 'landed']]), now);
	const row = rows()[0]!;
	assert.equal(row.state, 'open'); assert.equal(row.until, now + 1000); assert.ok(!('after' in row));
	assert.deepEqual(row.waitsOn, links.map((link, i) => ({ link, state: ['returned', 'dropped', 'landed', 'open'][i], blocking: i !== 2 })));
	assert.match(text(), /blocked · 3\/4 links blocking · until 2026-12-12T12:00:01.000Z/);
	assert.ok(text(now + 1000).includes(`${it.id} blocked · 3/4 links blocking`));
	assert.doesNotMatch(text(now + 1000), /until| · after /);
});

test('the project list and the board agree about blocked work without echoing unparsed store text', () => {
	const { root, post, rows, text } = panel();
	const it = post(root, ['car:abcdef0', 'car:abcdef0\nprivate note']);
	for (const out of [bossPool('', root, root, now), text()]) assert.ok(out.includes(`${it.id} blocked · 2/2 links blocking`), out);
	assert.doesNotMatch(JSON.stringify(rows()), /private note/);
});

test('a claimed row keeps its holder while waiting; legacy rows without links keep their after count', () => {
	const { root, post, rows, text } = panel();
	const it = post(root);
	assert.ok(!('waitsOn' in rows()[0]!));
	claimItem(root, poolKey(root).key, it.id, { by: '12345678-session', now });
	storeOf(it.project).transact(it.id, 'mirror', r => {
		r.local.waits = ['car:abcdef0']; r.local.until = new Date(now + 1000).toISOString(); return r;
	});
	assert.match(text(), /claimed by 12345678 · 1\/1 link blocking · until /);
	const legacy = { ...rows()[0]!, waitsOn: undefined, until: undefined, after: 2 };
	assert.match(poolText([legacy], now)[0]!, /claimed by 12345678 .* · after 2$/);
});
