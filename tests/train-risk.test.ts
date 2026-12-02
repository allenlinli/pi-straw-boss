import assert from 'node:assert/strict';
import test from 'node:test';
import {parseSlip} from '../src/train/accept.ts';
import { loadRefusals, rowRefusal } from '../src/train/risk.ts';
test('floor overrides heavy cap and budget, but not missing declarations',()=>{
 const heavy={tier:'heavy',declared:'heavy',signals:['migration']} as const;
 const cfg={maxWaitMin:60,budget:4,minCars:2,maxCars:32,maxHeavy:1};
 assert.deepEqual(loadRefusals([{risk:heavy},{risk:heavy}],cfg),[]);
 assert.match(loadRefusals(Array(3).fill({risk:heavy}),cfg).join(' '),/budget.*12.*4.*maxHeavy.*3.*1/);
 assert.match(loadRefusals([{}],cfg).join(' '),/risk/);
 assert.match(String(rowRefusal({...heavy,declared:'light',bumped:'2026-12-02-a'})),/tier/);
});
import { sizing } from '../src/train/risk.ts';
test('effective budget inherits and checks floor against ceiling',()=>{
 assert.deepEqual(sizing({budget:6},{maxHeavy:0}),{maxWaitMin:60,minCars:4,budget:6,maxCars:32,maxHeavy:0});
 assert.match(String(sizing({budget:6},{maxCars:2})),/minCars.*4.*maxCars.*2/);
 assert.deepEqual(sizing({},{maxCars:2}),{maxWaitMin:60,minCars:4,maxCars:2,maxHeavy:1});
});
test('settings reject invalid individual fields without treating zero as absent',()=>{
 for(const [field,value] of [['maxHeavy',-1],['budget',0],['budget',1.5],['minCars',33],['minCars',0],['maxCars',0],['maxWaitMin',-1]] as const) assert.match(String(sizing({budget:4},{[field]:value})),new RegExp(field));
 assert.equal(typeof sizing({},{maxWaitMin:0,maxHeavy:0}),'object');
});
const head='a'.repeat(40);
test('scope and signals count characters, not UTF-16 code units',()=>{
 const problems=(scope:string,signals:string)=>parseSlip(`head: ${head}\nreview: passed\nrisk: light @ ${head} | scope: ${scope} | signals: ${signals}`).problems;
 assert.deepEqual(problems('🚂'.repeat(160),Array(6).fill('🚂'.repeat(80)).join('; ')),[]);
 for(const [scope,signals] of [['x'.repeat(161),'x'],['ok','x'.repeat(81)],['ok',''],['ok',Array(7).fill('x').join('; ')]]) assert.match(problems(scope!,signals!).join(' '),/risk/);
});
test('worker declares at the slip head',()=>{
 const slip=(risk:string)=>parseSlip(`head: ${head}\nreview: passed\nrisk: ${risk} | scope: parsing | signals: shared API`);
 assert.deepEqual(slip(`medium @ ${head}`).problems,[]);
 const line=`risk: medium @ ${head} | scope: API | signals: schema`;
 assert.match(parseSlip(`head: ${head}\n${line}`).problems.join(' '),/after review/);
 assert.match(slip(`medium @ ${'b'.repeat(40)}`).problems.join(' '),/re-declare/);
});

test('departure copies declared tier and ordered signals from the forwarded slip', async()=>{
 const { receiptRisk } = await import('../src/train/risk.ts');
 const value=`heavy @ ${head} | scope: schema | signals: migration; shared API`;
 const row={declared:'heavy',tier:'heavy',signals:['migration','shared API']} as const;
 assert.equal(receiptRisk(value,head,row,true),undefined);
 for(const bad of [undefined,{...row,declared:'light' as const},{...row,signals:['shared API','migration']}]) assert.match(String(receiptRisk(value,head,bad,true)),/forwarded/);
 assert.match(String(receiptRisk(undefined,head,row,false)),/forwarded/);
 assert.equal(receiptRisk(undefined,head,undefined,false),undefined);
});

test('declaration refusal distinguishes missing head, malformed head and stale declaration',async()=>{
 const {declarationRefusal}=await import('../src/train/risk.ts');const risk=`heavy @ ${head} | scope: migrate | signals: schema`;
 assert.match(String(declarationRefusal(risk)),/missing.*head/);assert.match(String(declarationRefusal(risk,'abc')),/malformed.*head/);
 const next='b'.repeat(40), why=String(declarationRefusal(risk,next));assert.ok(why.includes(head)&&why.includes(next)&&why.includes('re-declare'));
});

test('no budget preserves count-only settings and allows an app to opt out',()=>{
 for(const [project,app] of [[{},{maxCars:0,maxWaitMin:-2}],[{budget:6},{budget:null,maxCars:2}]] as const){
  const limits=sizing(project,app);assert.notEqual(typeof limits,'string');if(typeof limits==='string')return;
  assert.equal(limits.budget,undefined);assert.deepEqual(loadRefusals(Array(10).fill({}),limits),[]);
 }
});

test('count-only departure forbids point and budget claims',async()=>{
 const {validDeparts}=await import('../src/train/board.ts');const d={maxCars:4,maxWaitMin:60,oldest:'2026-12-02T00:00:00Z'};
 assert.equal(validDeparts(d,false),true);assert.equal(validDeparts({...d,points:3,budget:6},false),false);assert.equal(validDeparts({...d,points:3,budget:6},true),true);
});
test('a risk line with control, bidi or zero-width characters is refused, as ttt refuses it',async()=>{
 const {declarationRefusal}=await import('../src/train/risk.ts');const h='a'.repeat(40);
 for(const bad of ['‮','​','⁦','\u0007'])assert.match(String(declarationRefusal(`light @ ${h} | scope: one${bad}view | signals: ui`,h)),/give light, medium or heavy/);
 assert.equal(declarationRefusal(`light @ ${h} | scope: 一個畫面 ✓ | signals: ui; 文案`,h),undefined);
});
