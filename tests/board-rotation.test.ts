import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Pane } from '../src/herdr.ts';
import { artifacts, subagents, subagentsOfAll } from '../src/netdata.ts';
import { childEnded } from '../src/server/childtie.ts';
import { createThreads } from '../src/server/threads.ts';
import { threadReply } from '../src/server/threadsops.ts';
import type { Request } from '../src/server/socket.ts';
import { slotOf } from '../src/server/record.ts';
import { createKit, type Config } from '../src/state.ts';
import { createBoard } from '../src/transfer/board.ts';
import { createBossPair } from '../src/bosspair.ts';
import { boardKey } from '../src/transfer/board-record.ts';
import { reviewPermit } from '../src/review/host.ts';
import { HOST_STATE_KEY, hostState, setHostState } from '../src/host/state.ts';
import { fakePi } from './host-fake.ts';
import type { Ask } from '../src/host.ts';

function world(t: TestContext) {
	const old = hostState(), notices: string[] = [];
	setHostState({ state: 'active', from: 'board test' });
	t.after(() => { if (old) setHostState(old); else Reflect.deleteProperty(globalThis, HOST_STATE_KEY); });
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'sb-board-'))), sessions = join(root, 'sessions'), folder = join(sessions, 'project');
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const at = { paneId: 'w:p1', tabId: 'w:t1', workspaceId: 'w' };
	const address = (id: string) => ({ id, file: join(folder, `start_${id}.jsonl`) });
	const a = address('original'), b = address('second'), c = address('third');
	const pane = (file: string, pane_id = at.paneId, agent_status = 'idle'): Pane => ({ pane_id, agent: 'pi', agent_status, workspace_id: 'w', tab_id: 'w:t1', agent_session: { value: file } });
	const launch = (parent: typeof a, id: string, name: string, stamp = 'first') => {
		const art = artifacts(parent.file), session = join(folder, `${stamp}_${id}-a-b-c.jsonl`), activityFile = join(art, 'subagent-activity', `${id}.json`);
		mkdirSync(join(art, 'subagent-scripts'), { recursive: true });
		mkdirSync(dirname(activityFile), { recursive: true });
		writeFileSync(activityFile, JSON.stringify({ runningChildId: id, phase: 'active' }));
		writeFileSync(join(art, 'subagent-scripts', `${name}-${id}.sh`), `PI_SUBAGENT_ID='${id}' PI_SUBAGENT_NAME='${name}' PI_SUBAGENT_SESSION='${session}'`);
		return { session, activityFile, child: id };
	};
	const dir = join(slotOf(root, {}).dir, 'threads');
	const make = () => createThreads({ dir, now: Date.now, ended: childEnded, timer: () => () => {}, async notify(owner) { notices.push(owner); return true; } });
	let threads = make(), stop = threads.start();
	t.after(() => stop());
	const ask = (q: Record<string, unknown>) => threadReply(threads, q as Request, sessions)!;
	const kit = (owner: typeof a) => {
		const k = createKit(fakePi('board').pi, { stateDir: root, env: { PI_INTERCOM_SESSION_ID: owner.id } } as unknown as Config);
		Object.assign(k.s, { at: { ...at }, file: owner.file, joined: true, isMain: true });
		return k;
	};
	const w = launch(a, 'worker1', 'build'), r = launch(a, 'reviewer1', 'check');
	const runs = [w, r].map(({ child }, i) => ({ id: child, name: i ? 'check' : 'build', persistent: false, delivery: 'pending' }));
	const attempt = (from = a) => ({ transferId: randomUUID(), from, runs });
	const successor = (change: ReturnType<typeof attempt>, to: typeof a) => {
		const k = kit(to);
		k.s.saved.rotation = { from: change.from.id, to: to.id, file: change.from.file, transferId: change.transferId, pane: at.paneId, tab: at.tabId, name: 'work', at: Date.now(), prompt: '' };
		return { k, receipt: { ...change, to }, board: createBoard(k, ask), pair: createBossPair(k, { ask, remote: () => false }) };
	};
	const pair = (owner = a) => ask({ cmd: 'thread-pair', owner: owner.id, worker: 'build', reviewer: 'check' });
	return { a, b, c, at, pane, launch, dir, ask, kit, w, r, attempt, pair, successor, notices, restart() { stop(); threads = make(); stop = threads.start(); } };
}

test('review checks follow board custody and never authorize a second launch for an inherited reviewer', async t => {
	const { a, b, at, kit, ask, pair, attempt, successor, w, notices } = world(t);
	await pair();
	const start = attempt(), next = successor(start, b), check = { cmd: 'thread-launch', op: 'check', name: 'check' };
	await createBoard(kit(a), ask).prepare(start);
	assert.equal((await ask({ ...check, owner: a.id })).ok, false, 'the board is frozen');
	await next.board.claim(next.receipt);
	await next.board.activate(next.receipt);
	assert.equal((await ask({ ...check, owner: a.id })).ok, false, 'retired owner');
	assert.equal((await ask({ ...check, owner: b.id })).ok, false, 'no receipt');
	const key = boardKey(b.id, b.file, at);
	assert.ok(key);
	assert.equal((await ask({ cmd: 'thread-post', ...w, thread: 'T1', tag: 'review', text: 'ready', to: ['reviewer'] })).ok, true);
	assert.deepEqual(notices, [], 'the transferred reviewer is already launched even before first contact');
	assert.match((await next.pair.read('T1')).text, /reviewer running/);
	assert.match(String((await ask({ ...check, owner: b.id, boardKey: key })).error), /already running/);
	await assert.rejects(async () => reviewPermit(next.k.pi, 'duplicate', 'check', false, undefined), /fresh admission/);
	assert.equal((await ask({ cmd: 'thread-pair', owner: b.id, boardKey: key, worker: 'new', reviewer: 'reader' })).thread, 'T2');
	assert.equal((await ask({ ...check, owner: b.id, boardKey: key, name: 'reader' })).state, 'deferred');
});

test('a repeated wrong wait alerts only the controller and the same transferred reviewer can resume from its new activity path', async t => {
	const { a, b, kit, ask, pair, attempt, successor, launch, w, r, notices } = world(t);
	await pair();
	assert.ok((await ask({ cmd: 'thread-member', ...r })).member);
	const start = attempt(), next = successor(start, b);
	await createBoard(kit(a), ask).prepare(start);
	await next.board.claim(next.receipt);
	await next.board.activate(next.receipt);
	for (const call of ['one', 'two']) assert.equal((await ask({ cmd: 'thread-wait', ...w, thread: 'T1', call })).state, 'guide');
	assert.deepEqual(notices, [b.id]);
	const same = launch(b, r.child, 'check', 'again');
	writeFileSync(r.activityFile, JSON.stringify({ runningChildId: r.child, phase: 'done' }));
	assert.equal((await ask({ cmd: 'thread-post', ...same, thread: 'T1', tag: 'done', text: 'OK', to: ['main'] })).n, 1);
});

test('a server cannot transfer a thread on a bare socket request or a guessed operation id', async t => {
	const { ask, a, b, attempt } = world(t);
	const reply = await ask({ cmd: 'thread-board', op: 'activate', ...attempt(), to: b, nonce: randomUUID() });
	assert.equal(reply?.ok, false, 'the board must explicitly reject an unproved request');
	assert.equal((await ask({ cmd: 'thread-pair', owner: a.id, worker: 'build', reviewer: 'check' })).ok, true);
});

test('two rotations keep a held wait, exact launches, intermediate fallback, and the original thread reference', async t => {
	const { a, b, c, w, r, kit, ask, pair, attempt, successor, pane, launch, restart } = world(t);
	const source = createBoard(kit(a), ask), first = attempt(), next = successor(first, b);
	assert.equal((await pair()).thread, 'T1');
	const waiting = ask({ cmd: 'thread-wait', ...r, thread: 'T1' });
	await source.prepare(first);
	assert.equal((await pair()).ok, false);
	assert.equal((await ask({ cmd: 'thread-post', ...w, thread: 'T1', tag: 'review', text: 'head abc', to: ['reviewer'] })).n, 1);
	assert.equal((await waiting).state, 'posts');
	await next.board.claim(next.receipt);
	await next.board.claim(next.receipt);
	await assert.rejects(source.abort(first));
	assert.equal((await pair(b)).ok, false);
	assert.equal(await next.pair.list(), undefined);
	const blocked = pane(w.session, 'w:p2', 'blocked'), reviewer = pane(r.session, 'w:p3', 'working');
	assert.deepEqual(subagents(pane(b.file), [blocked, reviewer], Date.now()), []);
	await next.board.activate(next.receipt);
	await next.board.claim(next.receipt);
	await next.board.activate(next.receipt);
	assert.equal((await next.pair.list())?.length, 1);
	assert.match((await next.pair.read('T1')).text, /Thread original\/T1.*1 post/);
	assert.equal((await ask({ cmd: 'thread-list', owner: b.id })).ok, false, 'no new rights from a session id');
	assert.equal((await ask({ cmd: 'thread-read', owner: 'someone', thread: 'original/T1' })).ok, true, 'explicit qualified references retain the existing visibility rule');
	assert.deepEqual(subagents(pane(b.file), [blocked, reviewer], Date.now()).map(x => [x.id, x.mark]), [[w.child, 'waiting'], [r.child, 'working']]);
	assert.deepEqual(subagents(pane(a.file), [blocked, reviewer], Date.now()), []);
	assert.deepEqual(subagents(pane(b.file, 'w:other'), [blocked, reviewer], Date.now()), []);
	const impostor = launch(b, 'impostor', 'check');
	assert.equal((await ask({ cmd: 'thread-member', ...impostor })).member, null);
	assert.equal((await ask({ cmd: 'thread-post', ...impostor, thread: 'T1', tag: 'done', to: ['main'], text: 'forged' })).ok, false);
	const fallback = launch(b, w.child, 'build', 'second');
	writeFileSync(w.activityFile, JSON.stringify({ runningChildId: w.child, phase: 'done' }));
	writeFileSync(fallback.activityFile, JSON.stringify({ runningChildId: w.child, phase: 'waiting' }));
	const second = attempt(b), last = successor(second, c);
	await next.board.prepare(second);
	await last.board.claim(last.receipt);
	await last.board.activate(last.receipt);
	restart();
	await last.board.claim(last.receipt);
	await assert.rejects(next.board.activate(next.receipt));
	await assert.rejects(source.prepare(attempt()));
	assert.equal(await next.pair.list(), undefined);
	const parent = pane(c.file), replacement = pane(fallback.session, 'w:p4', 'idle');
	const rows = subagentsOfAll([parent, replacement, reviewer], Date.now())(parent);
	assert.deepEqual(rows.map(x => [x.id, x.file, x.mark]), [[w.child, fallback.session, 'waiting'], [r.child, r.session, 'working']]);
	assert.deepEqual((await ask({ cmd: 'thread-member', ...fallback })).member, { thread: 'T1', as: 'worker', rounds: 3 });
	assert.equal((await ask({ cmd: 'thread-post', ...fallback, thread: 'T1', tag: 'review', text: 'new head', to: ['reviewer'] })).n, 2);
	assert.equal((await ask({ cmd: 'thread-post', ...r, thread: 'T1', tag: 'done', to: ['main'], text: 'approved' })).n, 3);
	assert.match((await last.pair.read('T1')).text, /Thread original\/T1.*closed: done/);
});

test('a forged, stale or mismatched receipt cannot enter a pair; abort confirms an unclaimed offer even after a lost reply', async t => {
	const { a, b, c, ask, kit, pair, attempt, successor } = world(t);
	const start = attempt(), from = kit(a), source = createBoard(from, ask), next = successor(start, b);
	const wrongEcho: Ask = async q => ({ ...await ask(q), echo: randomUUID() });
	assert.equal((await pair()).ok, true);
	await assert.rejects(createBoard(from, wrongEcho).prepare(start), /mismatched receipt/);
	await assert.rejects(source.abort(attempt()));
	await assert.rejects(next.board.activate(next.receipt));
	await assert.rejects(next.board.claim({ ...next.receipt, runs: [] }));
	await assert.rejects(next.board.claim({ ...next.receipt, to: c }));
	next.k.s.at.paneId = 'w:p5';
	await assert.rejects(next.board.claim(next.receipt));
	next.k.s.at.paneId = from.s.at.paneId;
	next.k.s.isMain = false;
	await assert.rejects(next.board.claim(next.receipt));
	next.k.s.isMain = true;
	next.k.s.saved.rotation = null;
	await assert.rejects(next.board.claim(next.receipt));
	await source.abort(start);
	await source.abort(start);
	await assert.rejects(source.prepare(start));
	await assert.rejects(successor(start, c).board.claim({ ...start, to: c }));
	assert.equal((await ask({ cmd: 'thread-list', owner: a.id })).ok, true);
	const missing = { ...attempt(), runs: start.runs.slice(0, 1) };
	await assert.rejects(source.prepare(missing), /unaccounted/);
	await source.abort(missing);
});

test('a server that never received a prepare does not strand the old main or accept a late request', async t => {
	const { a, kit, ask, attempt, pair } = world(t);
	let delayed: Record<string, unknown> | undefined;
	const source = createBoard(kit(a), async q => { delayed = q; return { ok: false, error: 'old server' }; });
	const first = attempt();
	await assert.rejects(source.prepare(first), /old server/);
	await source.abort(first);
	assert.equal((await ask(delayed!)).ok, false);
	assert.equal((await pair()).ok, true);
});

test('an already closed member needs an exact terminal record; the surviving child and the pair stay attached', async t => {
	const { a, b, w, r, kit, ask, attempt, pair, successor } = world(t);
	const source = createBoard(kit(a), ask);
	await pair();
	await ask({ cmd: 'thread-member', ...r });
	const partial = () => ({ ...attempt(), runs: attempt().runs.slice(0, 1) });
	for (const runningChildId of ['someone-else', undefined]) {
		writeFileSync(r.activityFile, JSON.stringify({ runningChildId, phase: 'done' }));
		const invalid = partial();
		await assert.rejects(source.prepare(invalid), /unaccounted/);
		await source.abort(invalid);
	}
	writeFileSync(r.activityFile, JSON.stringify({ runningChildId: r.child, phase: 'done' }));
	const start = partial(), next = successor(start, b);
	await source.prepare(start);
	await next.board.claim(next.receipt);
	await next.board.activate(next.receipt);
	assert.equal((await next.pair.list())?.length, 1);
	assert.equal((await ask({ cmd: 'thread-post', ...w, thread: 'T1', tag: 'blocked', text: 'reviewer ended', to: ['main'] })).n, 1);
});

test('a moved main keeps its board and can rotate again only on the same terminal', async t => {
	const { a, b, c, w, kit, pair, pane, ask, attempt, successor } = world(t);
	const from = kit(a), start = attempt(), next = successor(start, b);
	from.s.at.terminalId = next.k.s.at.terminalId = 'term-1';
	await pair();
	await createBoard(from, ask).prepare(start);
	await next.board.claim(next.receipt);
	await next.board.activate(next.receipt);
	const moved = { paneId: 'v:p8', tabId: 'v:t7', workspaceId: 'v', terminalId: 'term-1' };
	const visible = (terminal_id: string) => subagents({ ...pane(b.file), pane_id: moved.paneId, tab_id: moved.tabId, workspace_id: moved.workspaceId, terminal_id }, [pane(w.session, 'w:p2', 'blocked')], Date.now()).filter(x => !x.ended);
	next.k.s.at = { ...moved };
	assert.equal(visible('term-1').length, 1, 'inherited worker still blocks close after its parent moves');
	assert.equal((await next.pair.list())?.length, 1);
	assert.equal(visible('other').length, 0);
	next.k.s.at = { ...from.s.at, terminalId: 'other' };
	assert.equal(await next.pair.list(), undefined, 'even a reused pane id on another terminal gets no rights');
	await assert.rejects(next.board.prepare(attempt(b)), /pane changed/);
	next.k.s.at = { ...moved };
	const second = attempt(b), last = successor(second, c);
	await next.board.prepare(second);
	last.k.s.at = { ...moved };
	Object.assign(last.k.s.saved.rotation!, { pane: moved.paneId, tab: moved.tabId });
	await last.board.claim(last.receipt);
	await last.board.activate(last.receipt);
	assert.equal((await last.pair.list())?.length, 1);
	let execute!: (id: string, input: object) => Promise<{ details: { thread: string } }>;
	last.k.pi.registerTool = tool => { execute = tool.execute as unknown as typeof execute; };
	last.pair.addTool();
	assert.equal((await execute('pair', { worker: 'second', reviewer: 'other' })).details.thread, 'T2');
});

test('an inherited pair reserves its member names and short id; same-name children and wrong panes cannot borrow it', async t => {
	const { a, b, ask, kit, pair, attempt, successor, launch } = world(t);
	const start = attempt(), next = successor(start, b);
	await pair();
	await createBoard(kit(a), ask).prepare(start);
	await next.board.claim(next.receipt);
	await next.board.activate(next.receipt);
	const impostor = launch(a, 'impostor', 'check');
	assert.equal((await ask({ cmd: 'thread-member', ...impostor })).member, null);
	assert.equal((await ask({ cmd: 'thread-post', ...impostor, thread: 'T1', tag: 'done', to: ['main'], text: 'forged' })).ok, false);
	let execute!: (id: string, input: object) => Promise<{ details: { thread: string } }>;
	next.k.pi.registerTool = tool => { execute = tool.execute as unknown as typeof execute; };
	next.pair.addTool();
	await assert.rejects(execute('pair', { worker: 'build', reviewer: 'new' }), /open thread T1/);
	assert.equal((await execute('pair', { worker: 'new', reviewer: 'newer' })).details.thread, 'T2');
	assert.match((await next.pair.read('T1')).text, /original\/T1/);
	assert.match((await next.pair.read('T2')).text, /second\/T2/);
	next.k.s.at.paneId = 'w:other';
	assert.equal(await next.pair.list(), undefined);
	await assert.rejects(execute('pair', { worker: 'third', reviewer: 'fourth' }), /does not control/);
});
