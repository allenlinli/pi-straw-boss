import assert from 'node:assert/strict';
import test from 'node:test';
import {parseSlip} from '../src/train/accept.ts';
const head='a'.repeat(40);
test('worker declares at the slip head',()=>{
 const slip=(risk:string)=>parseSlip(`head: ${head}\nreview: passed\nrisk: ${risk} | scope: parsing | signals: shared API`);
 assert.deepEqual(slip(`medium @ ${head}`).problems,[]);
 assert.match(slip(`medium @ ${'b'.repeat(40)}`).problems.join(' '),/re-declare/);
});
