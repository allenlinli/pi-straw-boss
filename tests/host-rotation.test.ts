import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fakePi } from './host-fake.ts';
import { registerSteer } from '../src/host/steer.ts';
import { simpleApi } from '../src/host/surface.ts';
import { keptEnds, resultDelivery } from '../src/host/result-delivery.ts';
import { hostCancel, hostChildren } from '../src/host/park.ts';
import { RUN_END_EVENT } from '../src/host/run-end.ts';
import { abortHost, activateHost, claimHost, prepareHost } from '../src/host/rotation.ts';

const globals = globalThis as unknown as Record<symbol, unknown>;
const runtime = Symbol.for('pi-subagents/runtime');
const rotation = Symbol.for('pi-straw-boss/host-rotation/v1');
const prior = globals[runtime];
afterEach(() => { globals[runtime] = prior; delete globals[rotation]; keptEnds().clear(); });
const who = (id: string) => ({ id, file: `/sessions/${id}.jsonl` });
const script = (owner: string, id: string) => join('/sessions/artifacts', owner, 'subagent-scripts', `review-${id}.sh`);
const run = (id: string) => ({ id, name: 'review', agent: 'worker', persistent: false, delivery: 'pending' });
const end = (id: string, customType = 'subagent_result') => ({customType, content: id, display: true, details: {id, name:'review', sessionFile: `/child/${id}`}});
function world(...ids: string[]) {
	const runs = ids.map(run), rows = new Map(runs.map(r => [r.id, {...r, sessionFile: `/child/${r.id}`, launchScriptFile: script('a',r.id), harness:'agy', lifecycle:{ process:{kind:'running'}, delivery:'pending' } }]));
	const commands: string[] = [];
	globals[runtime] = {runningSubagents: rows, session:{getControlTaskId:(id:string)=>id, send:async(id:string)=>{commands.push(id);}}};
	const load = (id: string) => {
		const f = fakePi('test'), identity = who(id), entries: unknown[] = [], events: string[] = [];
		let idle = true;
		Object.assign(f.ctx, { isIdle: () => idle });
		const sm = Object.assign(f.ctx.sessionManager, {getSessionDir:()=>'/sessions',getSessionFile:()=>identity.file,getSessionId:()=>identity.id,getEntries:()=>entries});
		const notices: string[] = [];
		const delivery = resultDelivery(f.pi), api = simpleApi(f.pi, {persistentRole:()=>false, delivery, resumeNotices:()=>{notices.push(id);}});
		registerSteer(f.pi);
		api.registerTool({name:'subagent_cancel',parameters:{},execute:async()=>{commands.push('cancel');return {content:[]};}} as never);
		f.pi.events.on(RUN_END_EVENT, raw => events.push((raw as {id:string}).id));
		f.pi.events.on('straw-boss:withdraw-queued', () => commands.push('withdraw'));
		const call = async (name:string, args:object) => await f.tools.find(t=>t.name===name)!.tool!.execute('c',args,undefined,undefined,f.ctx) as {details:{status:string;resume?:unknown}};
		const steer = async (id:string) => (await call('subagent_steer',{id,message:'correct'})).details;
		const start = (previous?: string) => f.emit('session_start',{reason:previous?'new':'startup',previousSessionFile:previous && who(previous).file});
		const shutdown = (next: string) => f.emit('session_shutdown',{reason:'new',targetSessionFile:who(next).file});
		return {...f, sm, identity, entries, events, notices, delivery, api, call, steer, start, shutdown, busy:(v:boolean)=>{idle=!v;}};
	};
	const a = load('a'), b = load('b'), c = load('c');
	for (const row of rows.values()) a.entries.push({type:'message',message:{role:'toolResult',toolName:'subagent',details:{...row,status:'started'}}});
	const attempt = (from = a) => ({transferId:randomUUID(), from:{...from.identity}, runs});
	return { a,b,c,load,rows,commands,attempt };
}

test('the right directory but another script is not proof of launch',async()=>{
	const {a, rows, commands} = world('worker'); await a.start();
	rows.get('worker')!.launchScriptFile = script('a','other');
	assert.equal((await a.steer('worker')).status,'refused'); assert.deepEqual(commands,[]);
});

test('matching session id with another file cannot acknowledge or receive an end',async()=>{
	const {a} = world(); await a.start(); a.busy(true);
	a.api.sendMessage(end('old'),{triggerTurn:true}); a.sent.length = 0; a.busy(false);
	a.identity.file = '/elsewhere/a.jsonl';
	await a.emit('message_end',{message:{role:'custom',...end('old')}});
	assert.equal(keptEnds().size,1);
	await a.emit('agent_settled',{aborted:false}); assert.deepEqual(a.sent,[]);
});

test('two rotations retain the original run and a model fallback under the intermediate owner only',async()=>{
	const {a,b,c,rows,commands,attempt,load} = world('worker'); await a.start();
	const p = attempt(), r = {...p,to:b.identity};
	assert.equal((await a.steer('worker')).status,'delivered');
	assert.throws(()=>prepareHost({...p,transferId:'bad'}));
	assert.throws(()=>prepareHost({...p,runs:[]}));
	assert.throws(()=>prepareHost({...p,runs:[{...run('worker'),name:'other'}]}));
	assert.throws(()=>prepareHost({...p,from:{...p.from,file:'/other'}}));
	const offer = prepareHost(p); prepareHost(p);
	assert.throws(()=>offer.bind(b.sm));
	assert.equal((await a.steer('worker')).status,'refused');
	await assert.rejects(a.call('subagent_cancel',{name:'queued'}));
	await assert.rejects(hostCancel('worker',a.sm)); assert.deepEqual(hostChildren(a.sm),[]);
	await a.shutdown('b'); assert.throws(()=>abortHost(p));
	assert.throws(()=>offer.bind(c.sm)); offer.bind(b.sm); offer.bind(b.sm);
	await b.start('a'); assert.throws(()=>activateHost(r));
	assert.throws(()=>claimHost({...r,runs:[]}));
	assert.throws(()=>claimHost({...r,to:{...r.to,file:'/fake'}}));
	claimHost(r); claimHost(r); assert.throws(()=>abortHost(p));
	assert.equal((await b.steer('worker')).status,'refused');
	await assert.rejects(b.call('subagent_cancel',{name:'queued'}));
	assert.deepEqual(b.notices,[]);
	activateHost(r); claimHost(r); activateHost(r);
	assert.deepEqual(b.notices,['b']);
	assert.equal((await a.steer('worker')).status,'refused');
	assert.equal((await b.steer('worker')).status,'delivered');
	await assert.rejects(hostCancel('worker',a.sm)); await hostCancel('worker',b.sm);
	assert.deepEqual(commands,['worker','worker','cancel']);
	const row = rows.get('worker')!;
	row.launchScriptFile = script('b','worker'); row.sessionFile = '/child/fallback';
	const second = attempt(b), again = {...second,to:c.identity};
	assert.throws(()=>prepareHost({...second,transferId:p.transferId}));
	const next = prepareHost(second); await b.shutdown('c'); next.bind(c.sm); await c.start('b');
	claimHost(again); activateHost(again); assert.throws(()=>activateHost(r));
	assert.equal((await b.steer('worker')).status,'refused');
	assert.equal((await c.steer('worker')).status,'delivered');
	row.launchScriptFile = script('outsider','worker');
	assert.equal((await c.steer('worker')).status,'refused');
	row.launchScriptFile = script('b','worker');
	const other = load('other'); other.entries.push(...a.entries); await c.shutdown('other'); await other.start('c');
	assert.equal((await other.steer('worker')).status,'refused');
	assert.throws(()=>other.api.sendMessage(end('forged')));
	await assert.rejects(other.call('subagent_cancel',{name:'queued'}));
	assert.deepEqual(commands,['worker','worker','cancel','worker']);
});

test('an ordinary switch after activation keeps Maestro ends until the exact controller returns',async()=>{
	const {a,b,c,rows,attempt,load} = world('worker'); await a.start();
	const p = attempt(), r = {...p,to:b.identity}, offer = prepareHost(p);
	await a.shutdown('b'); offer.bind(b.sm); await b.start('a'); claimHost(r); activateHost(r);
	const fresh = {...rows.get('worker')!, id:'fresh', sessionFile:'/child/fresh', launchScriptFile:script('b','fresh')};
	rows.set(fresh.id,fresh); b.entries.push({type:'message',message:{role:'toolResult',toolName:'subagent',details:fresh}});
	await b.shutdown('c'); await c.start('b');
	const {createDelivery} = await import('@weihung1017/maestro/pi/subagents/delivery');
	const deliver = createDelivery({runtime:{runningSubagents:rows, liveApi:c.api} as never, updateWidget(){},startPersistentStopTimeout(){}}).deliverPiCompletion;
	for (const row of [...rows.values()]) {
		await deliver(row as never, {run:{},name:row.name,summary:'finished',sessionFile:row.sessionFile,elapsed:1,exitCode:0} as never, {id:row.id,name:row.name,prompt:'review',role:'worker'} as never, {} as never);
		assert.ok(!rows.has(row.id),'Maestro has retired this row');
		c.api.sendMessage(end(row.id)); // delayed duplicate from the same live API
	}
	await c.emit('agent_settled',{aborted:false}); assert.deepEqual([...c.events,...c.sent],[]);
	await c.shutdown('b');
	const wrong = load('b'); wrong.identity.file = '/copy'; await wrong.start('c'); await wrong.emit('resources_discover');
	assert.deepEqual([...wrong.events,...wrong.sent],[]);
	const back = load('b'); await back.emit('session_start',{reason:'resume',previousSessionFile:wrong.identity.file});
	await back.emit('resources_discover'); await back.emit('resources_discover');
	assert.deepEqual(back.events,['worker','fresh']); assert.equal(back.sent.length,2);
	for (const m of back.sent) await back.emit('message_end',{message:{role:'custom',...m as object}});
	await back.emit('agent_settled',{aborted:false}); assert.equal(back.sent.length,2);
});

test('send failure during activation retries only the unsent suffix, preserving the question and event ids',async()=>{
	const {a,b,attempt,rows} = world('one','two'); await a.start();
	const p = attempt(), r = {...p,to:b.identity}, offer = prepareHost(p);
	a.api.sendMessage(end('one'),{triggerTurn:true}); rows.delete('one');
	await a.shutdown('b'); offer.bind(b.sm); await b.start('a');
	assert.throws(()=>b.api.sendMessage(end('two')));
	claimHost(r);
	assert.throws(()=>b.api.sendMessage(end('foreign')));
	assert.throws(()=>b.api.sendMessage({...end('two'),details:{id:'two',name:'forged'}}));
	const question = end('two','subagent_ping');
	b.api.sendMessage(question,{triggerTurn:true}); rows.delete('two');
	b.api.sendMessage(end('one')); assert.deepEqual([...a.sent,...b.sent,...b.events],[]);
	const send = b.pi.sendMessage;
	b.pi.sendMessage = (m,o) => { if(m.content==='two') throw new Error('busy'); send(m,o); };
	assert.throws(()=>activateHost(r),/busy/); assert.deepEqual(b.events,['one']);
	assert.throws(()=>abortHost(p)); await assert.rejects(b.call('subagent_cancel',{name:'queued'}));
	b.pi.sendMessage = send; claimHost(r); activateHost(r); activateHost(r); b.api.sendMessage(question);
	assert.deepEqual(b.sent,[end('one'),question]); assert.deepEqual(b.events,['one','two']);
	assert.deepEqual(a.events,[]); assert.deepEqual(b.notices,['b']);
});

test('pre-switch abort restores only the original host and is safe after a lost reply',async()=>{
	const {a,attempt} = world('worker'); await a.start();
	const p = attempt(), offer = prepareHost(p);
	a.api.sendMessage(end('worker')); assert.deepEqual(a.sent,[]);
	assert.throws(()=>abortHost({...p,transferId:randomUUID()}));
	abortHost(p); abortHost(p); assert.throws(()=>prepareHost(p)); assert.throws(()=>offer.bind(a.sm));
	assert.deepEqual(a.events,['worker']); assert.deepEqual(a.sent,[end('worker')]);
	await a.call('subagent_cancel',{name:'queued'});
});

test('empty run list: only verified activation moves kept messages, not a copied parent or unrelated acknowledgement', async()=>{
	const {a,b,attempt,load} = world(); await a.start(); a.busy(true);
	const m = end('done'); a.api.sendMessage(m,{triggerTurn:true}); a.sent.length = 0; a.busy(false);
	const p = attempt(), r = {...p,to:b.identity}, offer = prepareHost(p);
	await a.emit('agent_settled',{aborted:false}); assert.deepEqual(a.sent,[]);
	await a.shutdown('b'); offer.bind(b.sm);
	const imposter = load('b'); imposter.identity.file = '/copy'; await imposter.start('a'); assert.throws(()=>claimHost(r));
	await imposter.emit('message_end',{message:{role:'custom',...m}});
	await b.start('a'); claimHost(r); await b.emit('agent_settled',{aborted:false});
	assert.deepEqual(b.sent,[]); assert.equal(keptEnds().size,1);
	activateHost(r); await a.emit('message_end',{message:{role:'custom',...m}});
	await b.emit('agent_settled',{aborted:false});
	assert.equal(keptEnds().size,1,'a replayed transfer waits for pi to record it');
	await b.emit('message_end',{message:{role:'custom',...m}});
	await b.emit('agent_settled',{aborted:false});
	assert.deepEqual(b.sent,[m]); assert.equal(keptEnds().size,0);
});

test('claim rechecks the original script; copied tool results cannot rebind a changed row',async()=>{
	const {a,b,attempt,rows} = world('worker'); await a.start();
	const p = attempt(), r = {...p,to:b.identity}, offer = prepareHost(p);
	await a.shutdown('b'); offer.bind(b.sm); await b.start('a');
	const row = rows.get('worker')!; row.launchScriptFile = script('b','forged');
	b.entries.push({type:'message',message:{role:'toolResult',toolName:'subagent',details:row}});
	assert.throws(()=>claimHost(r));
	row.launchScriptFile = script('a','worker'); claimHost(r); activateHost(r);
});

test('a full transfer outbox survives the ordinary queue cap until the receiving session records each result', async()=>{
	const ids = Array.from({length:51},(_,i)=>`w${i}`), {a,b,attempt,rows} = world(...ids); await a.start();
	const p = attempt(), r = {...p,to:b.identity}, offer = prepareHost(p);
	await a.shutdown('b'); offer.bind(b.sm); await b.start('a'); claimHost(r);
	for (const id of ids) { b.api.sendMessage(end(id),{triggerTurn:true}); rows.delete(id); }
	b.busy(true); activateHost(r); assert.equal(keptEnds().size,51);
	for (const id of ids) await b.emit('message_end',{message:{role:'custom',...end(id)}});
	assert.equal(keptEnds().size,0); assert.deepEqual(b.events,ids);
});
