import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {untilInput} from '../src/pool/timeblock.ts';
import {poolWait} from '../src/pool/waittool.ts';
import {claimable, pickOffer, type PoolMain} from '../src/pool/rule.ts';
import {claimItem,postItem,poolKey,readItem,returnItem,storeOf} from '../src/pool/store.ts';
import {untilOp, type WorkRecord} from '@weihung1017/work-store/rules';
import {poolList} from '../src/pool/list.ts';
import {poolHeadlines} from '../src/link/poolheadlines.ts';
import {pushItem} from '../src/pool/away.ts';
/** No link reached: the store's links of an empty pool. */
const none = () => undefined;
test('post and wait accept duration and ISO time; a time-only update preserves after',()=>{
 const dir=mkdtempSync(join(tmpdir(),'deadline-')),key=poolKey(dir).key,post=(after?:string[])=>postItem(dir,{project:dir,by:'session:boss',task:{subject:'timed'},now:10,after}),dep=post(),it=post([dep.id]);
 assert.equal(untilInput('2h',100),7200100);assert.equal(untilInput('1970-01-01T00:00:10Z',100),10000);assert.throws(()=>untilInput('later',100),/ISO/);
 poolWait(dir,key,'boss',[],{item:it.id,until:'2h'},100);assert.deepEqual(poolList(dir,100).items.find(r=>r.id===it.id)?.waitsOn,[`item:${dep.id} open`]);
});
test('pool list measures queue age from the latest deadline, keeps blocked time at zero, and ignores an explicit clear', () => {
	const dir = mkdtempSync(join(tmpdir(), 'reentry-')), key = poolKey(dir).key, min = 60_000;
	const post = (subject: string, now: number) => postItem(dir, { project: dir, by: 'session:boss', task: { subject }, now });
	const parked = post('parked', min), queued = post('queued', 2 * min);
	const rows = (at: number) => poolList(dir, at).items.map(r => [r.id, r.age, !!r.blocked]);
	const wait = (until: string) => poolWait(dir, key, 'boss', [], { item: parked.id, until }, 3 * min);
	wait('1m'); wait('5m');
	assert.deepEqual(rows(8 * min - 1), [[queued.id, '5m', false], [parked.id, '0m', true]]);
	assert.deepEqual(rows(8 * min), [[queued.id, '6m', false], [parked.id, '0m', false]]);
	assert.deepEqual(rows(10 * min), [[queued.id, '8m', false], [parked.id, '2m', false]]);
	wait('0s');
	assert.deepEqual(rows(10 * min), [[parked.id, '9m', false], [queued.id, '8m', false]]);
});

for (const writer of ['return', 'ttt']) test(`a past until supplied by ${writer} after posting never parked the open item`, () => {
	const dir = mkdtempSync(join(tmpdir(), 'stale-')), key = poolKey(dir).key, min = 60_000;
	const post = postItem(dir, { project: dir, by: 'session:boss', task: { subject: 'never parked' }, now: min });
	const until = new Date(3 * min).toISOString(), now = 4 * min;
	if (writer === 'return') {
		const got = claimItem(dir, key, post.id, { by: 'other', now: 2 * min }); assert.ok('n' in got);
		returnItem(dir, key, post.id, { n: got.n, now, why: 'returned', copy: { subject: 'never parked', metadata: { until } } });
	} else storeOf(dir).transact(post.id, 'ttt', r => untilOp(r, until, now) as WorkRecord);
	const item = readItem(dir, key, post.id)!;
	const main: PoolMain = { session: 'boss', name: 'boss', tabMain: true, doing: 0, ready: 0, runs: 0, covers: () => true, fits: () => true, offers: () => true };
	assert.deepEqual(pickOffer([item], [main], now, {}, none), []);
	assert.equal(poolList(dir, now).items[0]?.age, '3m');
});

test('a time-blocked item stays home until the precise deadline; only dispatch sees the time wait kind',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'until-')),it=postItem(dir,{project:dir,by:'session:boss',task:{subject:'timed job'},now:1,until:50});
 assert.equal(claimable(it,[it],49, undefined, none),false);assert.equal(claimable(it,[it],50, undefined, none),true);
 assert.equal(poolList(dir,49).items[0]?.until,new Date(50).toISOString());assert.deepEqual(poolHeadlines([it],'dispatch',49).items?.[0]?.waits,['time']);assert.deepEqual(poolHeadlines([it],'none',49),{count:1});
 await assert.rejects(pushItem({stateDir:dir,key:poolKey(dir).key,id:it.id,target:{team:'t',device:'d',label:'box'},now:49,send:async()=>assert.fail('premature push')}),/not open|blocked/);
});
