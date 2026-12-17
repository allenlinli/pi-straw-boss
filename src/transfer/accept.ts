import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ExtensionContext, SessionStartEvent } from '@earendil-works/pi-coding-agent';
import { moveHolds } from '../link/holds.ts';
import { markHandedOver } from '../roles.ts';
import { deliverRotation } from '../rotatestart.ts';
import { noteLedger } from '../server/ledger.ts';
import type { Kit, Rotation } from '../state.ts';
import { type Bound, confirmJournal, release, ticketFor } from './fence.ts';
import { claimMonitors } from './monitor.ts';
import { exchange, type HostReceipt, participants } from './participants.ts';

/** A disk record, a copied custom entry or a successful tab promotion is not a receipt. Check the runtime again after every server round trip. */
function verify(k: Kit, b: Bound, r: Rotation, start: SessionStartEvent, ctx: ExtensionContext) {
	const { s } = k, sm = ctx.sessionManager;
	if (s.stopped || s.closing || s.remoteOrigin || k.role() !== 'main' || !s.joined || s.fence?.id !== b.transferId || ticketFor(b.transferId)?.bound !== b ||
		start.reason !== 'new' || start.previousSessionFile !== b.from.file || s.saved.rotation !== r || !isDeepStrictEqual(r, b.rotation) ||
		b.to.id !== k.me() || b.to.id !== sm.getSessionId() || b.to.file !== s.file || b.to.file !== sm.getSessionFile() || sm.getHeader()?.parentSession !== b.from.file ||
		s.at.paneId !== b.pane || s.at.tabId !== b.tab || s.at.workspaceId !== b.workspace) throw new Error('Unverified rotation destination or main role');
}
export async function acceptLive(k: Kit, r: Rotation, start: SessionStartEvent, ctx: ExtensionContext) {
	const { s, pi, guiDir, tell } = k;
	const b = r.transferId && ticketFor(r.transferId)?.bound;
	if (!b) throw new Error('No setup binding for this transfer. Keep both records and contact the tower.');
	const check = () => verify(k, b, r, start, ctx);
	check();
	const { transferId, from, to, runs } = b, beganIdle = ctx.isIdle();
	const receipt = (): HostReceipt => structuredClone({ transferId, from, to, runs });
	const p = b.host ? participants(k, runs) : undefined;
	exchange(k, 'todo-ledger', 'claim', b, b.count, to);
	if (p) {
		exchange(k, 'maestro', 'claim', b, b.count, to);
		p.host.claimHost(receipt());
		await p.board.claim(receipt());
		check();
		exchange(k, 'maestro', 'receipt', b, b.count, to);
	}
	// Monitor claim installs its wakes synchronously. Its receipt operation belongs to the disposed source only.
	const ledger = () => exchange(k, 'todo-ledger', 'receipt', b, b.count, to);
	ledger();
	if (b.monitor) claimMonitors(pi, from.id, to.id, transferId);
	if (p) {
		await p.board.activate(receipt());
		check();
		ledger();
		exchange(k, 'maestro', 'activate', b, b.count, to);
		p.host.activateHost(receipt());
	}
	check();
	markHandedOver(guiDir, from.file, { at: r.at, to: to.id, tab: r.tab, pane: r.pane, rotated: true });
	try { moveHolds(join(guiDir, 'link'), k.cfg.now(), from.id, to.id); } catch { tell('Check device holds: the rotation could not move them.', 'warning'); }
	noteLedger(guiDir, { kind: 'handover', id: to.id, session: from.id, workspace: s.at.workspaceId, why: 'rotate' }, r.at, tell);
	// A wake started synchronously inside activation cannot pass before_agent_start until this attempt resolves.
	const heldStart = s.fence?.starting === true || (beganIdle && !ctx.isIdle());
	const busy = release(k, b, to, heldStart);
	deliverRotation(pi, s, r, undefined, !busy);
	confirmJournal(k, b);
}
