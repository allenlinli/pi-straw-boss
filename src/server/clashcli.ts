import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { checkoutProject, enclosingAppsDir, projectAppsDir } from '../train/appsconfig.ts';
import { slipFacts } from '../train/cars.ts';
import type { Candidate } from '../train/clash.ts';
import { SHA_RE, isName } from '../train/spec.ts';
import { compareCars } from './carclash.ts';
import { runGit } from './carops.ts';
import type { TrainIo } from './traincmds.ts';

export async function clashCli(flags:Record<string,string|true>,io:TrainIo) {
 const cwd=io.cwd ?? process.cwd(), app=flags.app, fail=(text:string)=>(io.err(text+'\n'),2);
 if(!isName(app) || Number(typeof flags.head==='string')+Number(typeof flags.slip==='string')!==1) return fail('train clash needs --app NAME and exactly one of --head SHA or --slip FILE');
 let x;
 if(typeof flags.slip==='string') { try { x=slipFacts(await readFile(resolve(cwd,flags.slip),'utf8')); } catch {} if(!x || x.app!==app || x.problems?.length || x.over) return fail('invalid slip or app mismatch'); }
 else { if(typeof flags.head!=='string'||!SHA_RE.test(flags.head)) return fail('invalid head (expected 40 hex digits)'); x={app,head:flags.head,tickets:[],branch:''}; }
 const project=checkoutProject(projectAppsDir(cwd) ?? enclosingAppsDir(cwd) ?? cwd); if(!project.ok) return fail(project.refusal);
 const asked=await io.clashQueue?.(project.project); if(!asked?.ok || !Array.isArray(asked.reply.candidates)) { io.err((asked && !asked.ok ? asked.error : 'no queue answer')+'\n'); return 1; }
 const result=await compareCars(cwd,x,asked.reply.candidates as Candidate[],runGit);
 io.out((flags.json ? JSON.stringify(result) : result.pairs.map(p=>`${p.tickets.join(', ')} (train ${p.train}, ${p.phase}): ${p.kind}${p.paths?.length ? ` in ${p.paths.join(', ')}` : ''}${p.note ? ` (${p.note})`:''}`).join('\n') || `no clash with ${result.count} queued cars${result.baseUnread ? ' (base was not read)' : ''}`)+'\n'); return 0;
}
