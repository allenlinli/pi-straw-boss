import assert from 'node:assert/strict';
import test from 'node:test';
import {parseSlip} from '../src/train/accept.ts';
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
