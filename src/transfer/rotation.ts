import { join } from 'node:path';
import type { ExtensionContext, SessionStartEvent } from '@earendil-works/pi-coding-agent';
import { acceptLive } from './accept.ts';
import { moveHolds } from '../link/holds.ts';
import { loadRecord, markHandedOver, recordPath } from '../roles.ts';
import { deliverRotation, ROTATE_MESSAGE } from '../rotatestart.ts';
import { noteLedger } from '../server/ledger.ts';
import { ENTRY, type Kit, type Rotation, type Saved } from '../state.ts';
import { resumeHandoff } from './pending.ts';
import { claimMonitors, monitorSource } from './monitor.ts';

export const ROTATE_COMMAND = 'sb-rotate';
export function recovery(from: string, transferId: string, to?: string, retry = false) {
	const next = retry ? 'The next turn retries the same claim only in this runtime.' : 'A reload or restart cannot claim an unaccepted rotation.';
	return `Unresolved monitor/loop transfer ${transferId} from session ${from}${to ? ` to ${to}` : ''}. Recovery only: do not direct work until custody is confirmed. Keep both session files. Inspect MonitorList and LoopList in the destination. ${next} If custody remains missing, resume the original session to reclaim an unclaimed offer. Do not replay commands. Tell the tower if the owner is unclear.`;
}

export function saveRotation(pi: Kit['pi'], s: Kit['s'], pendingRotation: NonNullable<Saved['pendingRotation']> | null) {
	s.saved.pendingRotation = pendingRotation;
	pi.appendEntry(ENTRY, { pendingRotation });
}

/** A crash can strand a source between prepare and setup. Only this original file may reclaim the exact offer; M refuses to abort a claim. */
function resumeSource({ pi, s, me, guiDir, tell }: Kit, id: string) {
	const p = s.saved.pendingRotation;
	if (!p || p.live || s.fence?.durable || id !== p.from || s.file !== p.file || me() !== id) return;
	const source = monitorSource(pi, 'rotate', id), handed = loadRecord(recordPath(guiDir, p.file))?.handedOver;
	if (handed?.rotated) {
		try { source.receipt(handed.to, p.transferId); } catch { return tell(recovery(id, p.transferId, handed.to), 'error'); }
		tell(`The rotation transferred monitor and loop custody to ${handed.to}. Do not replay commands.`, 'warning');
	} else {
		const why = source.abort(p.transferId);
		if (why) return tell(recovery(id, p.transferId) + why, 'error');
		tell('The interrupted rotation was cancelled. Check MonitorList and LoopList here. Do not replay commands.', 'warning');
	}
	saveRotation(pi, s, null);
	s.fence = undefined;
}

/** Pi emits resources_discover after every session_start handler, in either extension order. Promotion and custody are independent: a new member cannot displace a main. */
export function rotationDelivery(k: Kit, alert: (text: string) => void) {
	const { pi, s, me, guiDir, tell, cfg } = k;
	let ready = false, deferred = false, pending: (() => void | Promise<void>) | undefined, retry: (() => void | Promise<void>) | undefined;
	let start: SessionStartEvent, context: ExtensionContext, raised = false;
	const warn = (text: string) => {
		tell(text, 'error');
		if (!raised) { raised = true; alert(text); }
	};
	pi.on('session_start', (event, ctx) => { start = event; context = ctx; ready = raised = deferred = false; pending = retry = undefined; });
	pi.on('resources_discover', async (_, ctx) => {
		if (ready) return;
		ready = true;
		resumeHandoff(k, ctx.sessionManager.getSessionId());
		resumeSource(k, ctx.sessionManager.getSessionId());
		if (s.fence?.durable && (!s.saved.rotation?.live || start.reason !== 'new')) warn(s.fence.reason);
		const run = pending; pending = undefined; await run?.();
	});
	pi.on('turn_start', async () => { if (!s.fence?.durable) await retry?.(); });
	pi.on('agent_settled', event => {
		if (!deferred) return;
		deferred = false;
		const fence = s.fence;
		if (!fence?.id || !fence.receiving || !retry || fence.retry !== retry) return;
		if (event.aborted) return tell('Rotation retry cancelled. Held input is still waiting. Use /sb-rotate retry when ready.', 'warning');
		// Pi defers prompts FIFO during settle, even when isIdle() is true. Queue the command, never an activation wake:
		// the command runs after emission ends, or becomes a no-op if an earlier wake already settled this attempt.
		pi.sendUserMessage(`/${ROTATE_COMMAND} retry ${fence.id}`, { expandPromptTemplates: true });
	});
	pi.on('session_shutdown', () => { pending = retry = undefined; });
	return (r: Rotation, refused?: string) => {
		if (r.live || s.fence?.durable) {
			if (!s.fence || s.saved.rotation !== r) return;
			if (retry) return void retry();
			const fence = s.fence, event = start, ctx = context;
			let accepting = false;
			const verify = async () => {
				if (accepting || s.stopped || s.fence !== fence || event !== start || !ready) return;
				// Non-triggering custom messages flush ahead of a starting run, but behind a streaming one.
				if (!ctx.isIdle() && !fence.starting) { deferred = true; return; }
				accepting = true;
				const waiting = Promise.withResolvers<void>();
				fence.barrier = waiting.promise;
				try { await acceptLive(k, r, event, ctx); retry = undefined; }
				catch (e) { if (!s.stopped && start === event) warn(`${fence.reason} ${String(e)} Use /sb-rotate retry for this attempt only.`); }
				finally { delete fence.barrier; waiting.resolve(); accepting = false; }
			};
			fence.retry = retry = verify;
			if (ready) void verify(); else pending = verify;
			return;
		}
		if (r.transferId === undefined) return deliverRotation(pi, s, r, refused);
		if (retry) return;
		const transferId = r.transferId;
		const finish = () => {
			if (s.stopped || s.saved.rotation !== r) return;
			const to = me();
			try {
				if (!to || r.to !== to || !r.file || s.at.paneId !== r.pane || s.at.tabId !== r.tab) throw new Error('the destination changed');
				claimMonitors(pi, r.from, to, transferId);
				markHandedOver(guiDir, r.file, { at: r.at, to, tab: r.tab, pane: r.pane, rotated: true });
			} catch (error) {
				const why = `${recovery(r.from, transferId, r.to, true)} ${String(error)}`;
				tell(why, 'error');
				if (retry) return;
				retry = finish;
				const content = `sb: ${why}${refused !== undefined ? '\nMain role refused. After recovery, call boss_promote and verify the role.' : ''}\n${r.prompt}`;
				pi.sendMessage({ customType: ROTATE_MESSAGE, content, display: true }, { triggerTurn: true });
				return;
			}
			try { moveHolds(join(guiDir, 'link'), cfg.now(), r.from, to); } catch { tell('Check device holds: the rotation could not move them.', 'warning'); }
			noteLedger(guiDir, { kind: 'handover', id: to, session: r.from, workspace: s.at.workspaceId, why: 'rotate' }, r.at, tell);
			s.fence = undefined;
			if (!retry) return deliverRotation(pi, s, r, refused);
			retry = undefined;
			pi.appendEntry(ENTRY, { rotation: null });
			s.saved.rotation = null;
			tell('Rotation custody confirmed. The handoff and import instructions were already delivered.');
		};
		if (ready) finish(); else pending = finish;
	};
}
