import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {untilInput} from '../src/pool/timeblock.ts';
import {promotionDue} from '../src/pool/promotion-facts.ts';
import {poolWait} from '../src/pool/waittool.ts';
import {claimable, type Item, offerText, pickOffer, type PoolMain, waitsWhy, waitsText} from '../src/pool/rule.ts';
import {rank} from '../src/pool/rank.ts';
import {writeSide} from '../src/pool/side.ts';
import {mirrorCopy} from '../src/pool/waitstore.ts';
import {claimItem,poolDir,postItem,poolKey,readItem,returnItem,returnUnheld,storeOf,updateItem} from '../src/pool/store.ts';
import {homeTake, PUSH_ACK_MS, reverted} from '../src/link/pool.ts';
import {untilOp, type WorkRecord} from '@weihung1017/work-store/rules';
import {poolList} from '../src/pool/list.ts';
import {poolHeadlines} from '../src/link/poolheadlines.ts';
import {pushItem} from '../src/pool/away.ts';
/** No link reached: the store's links of an empty pool. */
const none = () => undefined;
function checkAge(item: Item, entry: number) {
	const day = 86_400_000;
	assert.equal(promotionDue(item, entry + day - 1, false), undefined);
	assert.equal(promotionDue(item, entry + day, false), 'unbound');
	if (!item.promotion?.returned) {
		assert.equal(promotionDue(item, entry + day - 1, true), undefined);
		assert.equal(promotionDue(item, entry + day, true), '24 hours');
	}
}
test('post and wait accept duration and ISO time; a time-only update preserves after',()=>{
 const dir=mkdtempSync(join(tmpdir(),'deadline-')),key=poolKey(dir).key,post=(after?:string[])=>postItem(dir,{project:dir,by:'session:boss',task:{subject:'timed'},now:10,after}),dep=post(),it=post([dep.id]);
 assert.equal(untilInput('2h',100),7200100);assert.equal(untilInput('1970-01-01T00:00:10Z',100),10000);assert.throws(()=>untilInput('later',100),/ISO/);
 poolWait(dir,key,'boss',[],{item:it.id,until:'2h'},100);assert.deepEqual(poolList(dir,100).items.find(r=>r.id===it.id)?.waitsOn,[`item:${dep.id} open`]);
});
const poster: PoolMain = { session: 'boss', name: 'boss', tabMain: true, doing: 0, ready: 0, runs: 0, covers: () => true, fits: () => true, offers: () => true };

test('pool list keeps the latest arrival time across repeated clears after expiry', () => {
	const dir = mkdtempSync(join(tmpdir(), 'reentry-')), key = poolKey(dir).key, min = 60_000;
	const post = (subject: string, now: number) => postItem(dir, { project: dir, by: 'session:boss', task: { subject }, now });
	const parked = post('parked', min), queued = post('queued', 2 * min);
	const rows = (at: number) => poolList(dir, at).items.map(r => [r.id, r.age, !!r.blocked]);
	const wait = (until: string, at = 3 * min) => poolWait(dir, key, 'boss', [], { item: parked.id, until }, at);
	wait('1m'); wait('5m');
	assert.deepEqual(rows(8 * min - 1), [[queued.id, '5m', false], [parked.id, '0m', true]]);
	assert.deepEqual(rows(8 * min), [[queued.id, '6m', false], [parked.id, '0m', false]]);
	assert.deepEqual(rows(10 * min), [[queued.id, '8m', false], [parked.id, '2m', false]]);
	wait('0s', 10 * min); wait('0s', 11 * min);
	checkAge(readItem(dir, key, parked.id)!, 8 * min);
	assert.deepEqual(rows(11 * min), [[queued.id, '9m', false], [parked.id, '3m', false]]);
});

for (const path of ['early lift', 'no room', 'lease', 'lost sidecar', 'holder cleared']) test(`parked time stays out of the queue after ${path}`, () => {
	const dir = mkdtempSync(join(tmpdir(), 'queue-clock-')), key = poolKey(dir).key, min = 60_000, entry = 600 * min;
	const post = (subject: string, now: number, until?: number) => postItem(dir, { project: dir, by: 'session:boss', task: { subject }, now, until });
	const { id } = post('parked', 0, path === 'early lift' ? 900 * min : entry), older = post('waiting', entry - min);
	if (path === 'early lift') {
		poolWait(dir, key, 'boss', [], { item: id, until: '0s' }, entry);
	} else {
		const held = claimItem(dir, key, id, { by: 'other', now: entry + min }); assert.ok('n' in held);
		const back = entry + 2 * min;
		if (path === 'lost sidecar') {
			writeSide(poolDir(dir, key), id, undefined);
			returnUnheld(dir, key, id, back, 'missing sidecar');
		} else {
			if (path === 'holder cleared') mirrorCopy(dir, key, held.item, { subject: 'parked' }, back);
			returnItem(dir, key, id, { n: held.n, now: back, why: path, ...(path === 'no room' && { release: true, uncounted: true }) });
		}
	}
	const now = entry + 3 * min, item = readItem(dir, key, id)!;
	assert.equal(item.state, 'open'); checkAge(item, entry);
	assert.deepEqual(poolList(dir, now).items.map(r => [r.id, r.age]), [[older.id, '4m'], [id, '3m']]);
	assert.equal(rank([item, older], () => false)[0]?.id, older.id);
	assert.match(offerText(item, dir, now), /queued 3 min ago/);
	assert.deepEqual(pickOffer([item], [poster], now, {}, none), [], 'a saved queue time grants no poster offer');
	assert.equal(waitsWhy(item, now, {}, { targeted: true, offered: false }), undefined);
	assert.match(waitsText(item, dir, entry + 15 * min, 'waited'), /has waited 15 min /);
	poolWait(dir, key, 'boss', [], { item: id, until: '2m' }, now);
	const reparked = readItem(dir, key, id)!;
	assert.equal(pickOffer([reparked], [poster], now + 2 * min, {}, none).length, 1);
	assert.equal(poolList(dir, now + 3 * min).items.find(r => r.id === id)?.age, '1m');
});

for (const path of ['ack timeout', 'device return']) test(`the home keeps queue entry after a push and ${path}`, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'queue-push-')), key = poolKey(dir).key, min = 60_000, entry = 600 * min;
	const post = (subject: string, now: number, until?: number) => postItem(dir, { project: dir, by: 'session:boss', task: { subject }, now, until });
	const { id } = post('parked', 0, entry), older = post('waiting', entry - min);
	const target = { team: 't', device: 'd', label: 'box' }, now = entry + min;
	const home = await pushItem({ stateDir: dir, key, id, target, now, send: async (_team, _device, message) => {
		assert.ok(message.op === 'push');
		assert.deepEqual(message.push.posted, { at: 0 });
		assert.ok(!('queueSince' in message.push) && !('queueSince' in message.push.task));
	} });
	const back = now + PUSH_ACK_MS;
	if (path === 'ack timeout') updateItem(dir, key, id, undefined, it => reverted(it, back));
	else {
		const msg = { item: id, pushId: home.away!.pushId };
		updateItem(dir, key, id, undefined, it => homeTake(it, { ...msg, op: 'ack' }, target.device, now).item);
		assert.equal(readItem(dir, key, id)?.state, 'sent');
		updateItem(dir, key, id, undefined, it => homeTake(it, { ...msg, op: 'refuse', why: 'returned' }, target.device, back).item);
	}
	const item = readItem(dir, key, id)!;
	assert.equal(item.state, 'open'); checkAge(item, entry);
	assert.deepEqual(poolList(dir, back + min).items.map(r => [r.id, r.age]), [[older.id, '13m'], [id, '12m']]);
	assert.equal(rank([item, older], () => false)[0]?.id, older.id);
	assert.deepEqual(pickOffer([item], [poster], back + min, {}, none), []);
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
	assert.deepEqual(pickOffer([item], [poster], now, {}, none), []);
	assert.equal(poolList(dir, now).items[0]?.age, '3m'); checkAge(item, min);
});

for (const path of ['holder lifts early', 'holder returns after arrival']) test(`a new park on a claimed copy also starts a new clock: ${path}`, () => {
	const dir = mkdtempSync(join(tmpdir(), 'queue-copy-')), key = poolKey(dir).key, min = 60_000;
	const { id } = postItem(dir, { project: dir, by: 'session:boss', task: { subject: 'work' }, now: 0, until: min });
	const held = claimItem(dir, key, id, { by: 'other', now: 2 * min }); assert.ok('n' in held);
	mirrorCopy(dir, key, held.item, { subject: 'work', metadata: { until: new Date(8 * min).toISOString() } }, 3 * min);
	const lift = path === 'holder lifts early';
	if (lift) mirrorCopy(dir, key, readItem(dir, key, id)!, { subject: 'work' }, 5 * min);
	returnItem(dir, key, id, { n: held.n, now: 10 * min, why: 'done waiting', copy: { subject: 'work' } });
	checkAge(readItem(dir, key, id)!, (lift ? 5 : 8) * min);
});

test('a later short park stays short even after the history rolls over; a legacy available stamp carries no poster offer', () => {
	const dir = mkdtempSync(join(tmpdir(), 'queue-legacy-')), key = poolKey(dir).key, day = 86_400_000;
	const { id } = postItem(dir, { project: dir, by: 'session:boss', task: { subject: 'older' }, now: 0 });
	storeOf(dir).transact(id, 'pool', r => { r.ext!.sb!.available = day; return r; });
	const old = readItem(dir, key, id)!;
	checkAge(old, day); assert.deepEqual(pickOffer([old], [poster], 2 * day, {}, none), []);
	poolWait(dir, key, 'boss', [], { item: id, until: '1h' }, 2 * day);
	for (let n = 1; n <= 21; n++) poolWait(dir, key, 'boss', [], { item: id, waitsOn: [`ticket:EX-${n}`] }, 2 * day + n);
	const it = readItem(dir, key, id)!;
	assert.equal(promotionDue(it, 2 * day + 22, true), undefined);
	checkAge(it, it.until!);
});

test('a time-blocked item stays home until the precise deadline; only dispatch sees the time wait kind',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'until-')),it=postItem(dir,{project:dir,by:'session:boss',task:{subject:'timed job'},now:1,until:50});
 assert.equal(claimable(it,[it],49, undefined, none),false);assert.equal(claimable(it,[it],50, undefined, none),true);
 assert.equal(poolList(dir,49).items[0]?.until,new Date(50).toISOString());assert.deepEqual(poolHeadlines([it],'dispatch',49).items?.[0]?.waits,['time']);assert.deepEqual(poolHeadlines([it],'none',49),{count:1});
 await assert.rejects(pushItem({stateDir:dir,key:poolKey(dir).key,id:it.id,target:{team:'t',device:'d',label:'box'},now:49,send:async()=>assert.fail('premature push')}),/not open|blocked/);
});
