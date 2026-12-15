import { carryLines } from '../carry.ts';
import type { MainKind } from '../duty.ts';
import { REARM_TEXT } from '../moments.ts';
import { keepMonitors } from './monitor.ts';

interface Instructions { handoff: string; todosPath?: string; fromFile?: string; carry?: boolean; duty?: MainKind; monitors?: boolean; waits?: string }
export function instructions(r: Instructions, mode: 'rotate' | 'handover') {
	const rotate = mode === 'rotate';
	return [
		...carryLines({ ...(r.todosPath && { todosPath: r.todosPath }), ...(r.fromFile && { fromFile: r.fromFile }), carry: r.carry ?? Boolean(r.todosPath) }, rotate ? 'its' : "the old main's"),
		...(r.waits ? [r.waits] : []),
		`Read the handoff file ${r.handoff} now and follow it as your session-rotation rule describes: take up the handoff todo and file it names. ${rotate ? 'sb carried over the replies it owed and reminds you of each.' : 'Keep its replies owed.'}`,
		...(r.monitors ? [keepMonitors] : r.duty === 'standing' ? [REARM_TEXT] : ['Check MonitorList and LoopList before acting. A handoff is not a request to rerun a command.']),
	];
}

export const rotationPrompt = (r: Instructions & { name: string; from: string; reason: string; forks: string; problems: string[] }) => [
	`Straw Boss: ${r.monitors ? 'this session was opened by' : 'this session took over from'} ${r.name} (session ${r.from}) in the same pane: it rotated itself with boss_rotate, and pi started this fresh session; its reason: ${r.reason}.`,
	...instructions(r, 'rotate'),
	`Your name, kind (${r.duty ?? 'coordinator'}), topic and tab are the old session's. The old session has ended; no reply to it is needed.`,
	...(r.forks ? [r.forks] : []),
	...(r.problems.length ? [`sb could not hand on: ${r.problems.join('; ')}. Tell the tower with call_tower if your work needs it.`] : []),
].join('\n');
