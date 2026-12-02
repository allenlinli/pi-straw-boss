import assert from 'node:assert/strict';
import test from 'node:test';
import {parseSlip} from '../src/train/accept.ts';
import { loadRefusals, rowRefusal } from '../src/train/risk.ts';
test('floor overrides heavy cap and budget, but not missing declarations',()=>{
 const heavy={tier:'heavy',declared:'heavy',signals:['migration']} as const;
 const cfg={budget:4,minCars:2,maxCars:32,maxHeavy:1};
 assert.deepEqual(loadRefusals([{risk:heavy},{risk:heavy}],cfg),[]);
 assert.match(loadRefusals(Array(3).fill({risk:heavy}),cfg).join(' '),/budget.*12.*4.*maxHeavy.*3.*1/);
 assert.match(loadRefusals([{}],cfg).join(' '),/risk/);
 assert.match(String(rowRefusal({...heavy,declared:'light',bumped:'2026-12-02-a'})),/tier/);
});
import { sizing } from '../src/train/risk.ts';
test('effective budget inherits and checks floor against ceiling',()=>{
 assert.deepEqual(sizing({budget:6},{maxHeavy:0}),{minCars:4,budget:6,maxCars:32,maxHeavy:0});
 assert.match(String(sizing({budget:6},{maxCars:2})),/minCars.*4.*maxCars.*2/);
 assert.deepEqual(sizing({},{maxCars:2}),{minCars:4,maxCars:2,maxHeavy:1});
});
const head='a'.repeat(40);
test('worker declares at the slip head',()=>{
 const slip=(risk:string)=>parseSlip(`head: ${head}\nreview: passed\nrisk: ${risk} | scope: parsing | signals: shared API`);
 assert.deepEqual(slip(`medium @ ${head}`).problems,[]);
 assert.match(slip(`medium @ ${'b'.repeat(40)}`).problems.join(' '),/re-declare/);
});
