import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pullOp} from '../src/server/poolpull.ts';
import {writeHeir} from '../src/carry.ts';
import {poolHeadlines,readPoolReport} from '../src/link/poolheadlines.ts';
import {capsList} from '../src/link/holdertypes.ts';
import {createPoolLink} from '../src/pool/away.ts';
import {postItem,readItem,poolKey,postItemOnce} from '../src/pool/store.ts';
import {newDispatch} from '../src/pool/dispatch.ts';
import type {Item} from '../src/pool/rule.ts';
test('dispatch headlines keep Chinese titles without terminal escapes or directional marks on send and receive',()=>{
 const dir=mkdtempSync(join(tmpdir(),'headline-')), what='修正\u001b[31m報價單\u202e\n篩選';const it=postItem(dir,{project:dir,by:'boss',now:1,task:{subject:what}}), report=poolHeadlines([it],'dispatch');for(const title of [report.items![0]!.what, readPoolReport(JSON.stringify({count:1,items:[{...report.items![0],what}]})).items![0]!.what]) {assert.match(title,/修正.*報價單.*篩選/);assert.doesNotMatch(title,/[\u001b\u202e\n]|\[31m/);}
});
test('personal work takes neither a count nor a headline slot; waiting and session-directed work still show',()=>{
 const dir=mkdtempSync(join(tmpdir(),'headline-person-'));
 const visible=Array.from({length:13},(_,n)=>postItem(dir,{project:dir,by:'session:poster',now:1,task:{subject:`work ${n}`}}));
 const first=visible[0]!, second=visible[1]!;
 const personal=postItem(dir,{project:dir,by:'boss',now:1,task:{subject:'private'}});
 const items=[{...personal,forUser:'alice'},{...first,for:{session:'main',until:60}},
  {...second,after:[first.id],until:50},...visible.slice(2)];
 for(const trust of ['none','status'])assert.deepEqual(poolHeadlines(items,trust,2),{count:13});
 const report=poolHeadlines(items,'dispatch',2);
 assert.equal(report.count,13);
 assert.deepEqual(report.items?.map(i=>i.what),visible.slice(0,12).map(i=>i.task.subject));
 assert.deepEqual(report.items?.[1]?.waits,['item','time']);
});
test('neither trust tier counts work permanently excluded by the pull rules',()=>{
 const dir=mkdtempSync(join(tmpdir(),'headline-pull-'));
 const plain=postItem(dir,{project:dir,by:'boss',now:1,task:{subject:'plain'}});
 const excluded:Record<string,Partial<Item>>={
  standing:{kind:'standing',every:300000}, received:{from:{team:'t',device:'box',label:'box',pushId:'1'.repeat(32),at:1,confirmed:2}},
  auto:{device:{to:'auto'}}, named:{device:{to:'box'}}, 'no session poster':{for:{session:'main',until:60}},
  closed:{state:'done'}, personal:{forUser:'alice'}, ticket:{source:{id:'T-1'}},
 };
 const leaked=Object.entries(excluded).filter(([,fields])=>{
  const items=[{...plain,...fields}], report=poolHeadlines(items,'dispatch',2);
  return poolHeadlines(items,'status',2).count || report.count || report.items?.length;
 });
 assert.deepEqual(leaked.map(([reason])=>reason),[]);
});
test('unresolved links use one existing dependency hint and never send references',()=>{
 const dir=mkdtempSync(join(tmpdir(),'headline-link-'));
 const plain=postItem(dir,{project:dir,by:'session:poster',now:1,task:{subject:'plain'}});
 const linked={...plain,links:['train:private-train','todo:private-id']};
 for(const item of [linked,{...linked,after:['private-item'],until:60}]){
  const wire=JSON.stringify(poolHeadlines([item],'dispatch',2));
  assert.doesNotMatch(wire,/private|train:|todo:/);
  assert.deepEqual(readPoolReport(wire).items?.[0]?.waits,item.until?['item','time']:['item']);
  assert.deepEqual(poolHeadlines([item],'status',2),{count:1});
 }
});
test('unaddressed eligible pulls start a push, tell the poster only after ack, and blocked pulls stay home',()=>{
 const dir=mkdtempSync(join(tmpdir(),'auto-pull-')), post=(after?:string[])=>postItem(dir,{project:dir,by:'session:poster',now:1,after,task:{subject:'Port parser'}}),it=post(),blocked=post([it.id]),told:string[]=[];
 const sink=createPoolLink({stateDir:dir,project:()=>dir,now:()=>2,log:()=>{},pullRefusal:()=>undefined,tell:(s,msg)=>told.push(`${s} ${msg}`)});
 const input={team:'t',from:'dev',fromLabel:'box',fromAttended:false,level:'dispatch',message:{op:'pull',item:it.id,pushId:'1'.repeat(32)}} as const;
 const [push]=sink.take(input);assert.equal(push?.op,'push');assert.equal(told.length,0);assert.equal(readItem(dir,poolKey(dir).key,it.id)?.state,'sending');
 sink.take({...input,message:{op:'ack',item:it.id,pushId:push!.pushId}});assert.match(told[0]!,/poster.*box/);
 const [no]=sink.take({...input,message:{...input.message,item:blocked.id}});assert.equal(no?.op,'refuse');assert.equal(readItem(dir,poolKey(dir).key,blocked.id)?.state,'open');
});
test('directed pulls ask the poster’s current successor; only that session can approve',async()=>{
 assert.ok(capsList({hello:false,waits:false,unitStop:false,operate:false,pool:true}).includes('pool.list'));
 const dir=mkdtempSync(join(tmpdir(),'pull-')), it=postItem(dir,{project:dir,by:'session:poster',now:1,for:{session:'directed',until:60},task:{subject:'Port parser'}}), told:string[]=[];
 const sink=createPoolLink({stateDir:dir,project:()=>dir,now:()=>2,log:()=>{},tell:(s,msg)=>told.push(`${s} ${msg}`)});
 const input={team:'t',from:'dev',fromLabel:'box',fromAttended:true,level:'none',message:{op:'pull',item:it.id,pushId:'1'.repeat(32)}} as const;
 writeHeir(dir,'poster','successor',2); sink.take(input); assert.equal(told.length,0); sink.take({...input,level:'dispatch'}); assert.match(told[0]!,/^successor .*pool.*post/); assert.equal(readItem(dir,poolKey(dir).key,it.id)?.state,'open');
 const t={team:'t',device:'dev',short:'dev',label:'box',poolOk:true,attended:false}, h={resolveTeammate:()=>({ok:true as const,...t,id:'dev'}),capsFor:()=>['pool.list'],sendPool:async()=>{},dispatchPeer:()=>true};
 const d={stateDir:dir,now:()=>3,self:()=>'home',attended:()=>true,targets:()=>[t],teamProject:()=>dir,send:async()=>{},log:()=>{}};
 const approve=(from:string)=>pullOp(h,d,{from,device:'dev',item:it.id,approve:true});for(const from of ['unrelated','poster'])await assert.rejects(approve(from),/home poster/);assert.equal((await approve('successor')).ok,true);
});
// Tower dispatch A1 (「維持現在的範圍」): a dispatched item reaches no peer, neither its headline nor its count, and a pull of it is refused.
test('a dispatch peer gets neither the headline nor the count of a dispatched item, and cannot pull it',()=>{
 const dir=mkdtempSync(join(tmpdir(),'headline-d-')), plain=postItem(dir,{project:dir,by:'boss',now:1,task:{subject:'plain'}});
 const d=newDispatch({event:'ev',requester:{id:'req'},tower:'sb-tower-wa',body:'secret work',cwd:dir,project:poolKey(dir).project,now:1,uid:'t_aaaaaaaaaa'}); postItemOnce(dir,d);
 const items=[plain,readItem(dir,poolKey(dir).key,d.id)!], report=poolHeadlines(items,'dispatch');
 assert.equal(report.count,1); assert.deepEqual(report.items!.map(i=>i.what),['plain']); assert.equal(poolHeadlines(items,'status').count,1);
 const sink=createPoolLink({stateDir:dir,project:()=>dir,now:()=>2,log:()=>{},pullRefusal:()=>undefined,tell:()=>{}});
 const out=sink.take({team:'t',from:'dev',fromLabel:'box',fromAttended:false,level:'dispatch',message:{op:'pull',item:d.id,pushId:'2'.repeat(32)}} as const);
 assert.notEqual(out[0]?.op,'push'); assert.equal(readItem(dir,poolKey(dir).key,d.id)?.state,'open');
});
