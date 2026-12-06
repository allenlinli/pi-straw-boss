import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {compareCars} from '../src/server/carclash.ts';
import {runGit} from '../src/server/carops.ts';
import {clashCli} from '../src/server/clashcli.ts';

test('real git: differing text, independent changes, missing object and a killed slow git',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'clash-')); t.after(()=>rm(dir,{recursive:true,force:true}));
 const git=(...args:string[])=>runGit(dir,args), file=(name:string,text:string)=>writeFile(join(dir,name),text);
 await git('init','-b','base'); await git('config','user.name','Tester'); await git('config','user.email','test@example.test');
 async function commit(path:string,text:string){await file(path,text); await git('add',path); await git('commit','-m',text); return git('rev-parse','HEAD');}
 await commit('a','base'); await git('checkout','-b','one'); const x={app:'web',branch:'one',tickets:['X'],head:await commit('a','one')};
 await git('checkout','-b','two','base'); const y={app:'web',branch:'two',tickets:['Y'],phase:'waiting' as const,head:await commit('a','two')};
 const r=await compareCars(dir,x,[y],runGit); assert.deepEqual(r.pairs[0]?.paths,['a']); assert.equal(r.pairs[0]?.kind,'conflict');
 const old=await compareCars(dir,x,[y],(cwd,args,env,ms)=>args.includes('merge-tree') ? Promise.reject(Object.assign(Error('unknown option'),{code:129})) : runGit(cwd,args,env,ms));
 assert.equal(old.pairs[0]?.kind,'files'); assert.deepEqual(old.pairs[0]?.paths,['a']); assert.match(old.pairs[0]?.note ?? '',/textual check skipped/);
 await git('checkout','-b','three','base'); assert.deepEqual((await compareCars(dir,x,[{...y,head:await commit('b','three')}],runGit)).pairs,[]);
 assert.equal((await compareCars(dir,x,[{...y,head:'a'.repeat(40)}],runGit)).pairs[0]?.kind,'unknown');
 await mkdir(join(dir,'.straw-boss')); await file('.straw-boss/apps.json',JSON.stringify({integration:{project:'demo'},apps:[{name:'web',integration:{base:'base'}}]}));
 const lines:string[]=[]; const io={cwd:dir,stateDir:dir,env:{},out:(s:string)=>lines.push(s),err:(s:string)=>lines.push(s),clashQueue:async()=>({ok:true as const,reply:{candidates:[y]}})};
 assert.equal(await clashCli({app:'web',head:x.head,json:true},io),0); assert.equal(JSON.parse(lines.pop()!).pairs[0].kind,'conflict'); assert.equal(await clashCli({app:'web',head:'bad'},io),2);
 if(process.platform!=='win32') { await writeFile(join(dir,'git'),'#!/bin/sh\nexec /bin/sleep 60\n',{mode:0o755}); const slow=await compareCars(dir,x,[y],(cwd,args,env,ms)=>runGit(cwd,args,{...env,PATH:dir},ms),Date.now,250); assert.equal(slow.pairs[0]?.note,'time'); }
});
