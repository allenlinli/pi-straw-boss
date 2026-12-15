import { clearHeir, endCarry, heirOf, readCarry } from '../carry.ts';
import { ENTRY, type Kit, type PendingHandoff } from '../state.ts';
import { monitorSource } from './monitor.ts';
import { heirStatus } from './receipt.ts';

type Runtime = Pick<Kit, 'pi' | 's' | 'guiDir' | 'me' | 'cfg'>;

export function savePending({ pi, s }: Runtime, pendingTransfer: PendingHandoff | null) {
	pi.appendEntry(ENTRY, { pendingTransfer });
	s.saved.pendingTransfer = pendingTransfer;
}

export function unresolvedHandoff(h: PendingHandoff) {
	const delivery = h.delivered ? 'Verify this successor.' : 'Delivery is uncertain. Ask the tower to check that session and pane; do not resend the handoff.';
	return `Unresolved handover from ${h.from} to session ${h.to} in tab ${h.tab}. ${delivery} Retry boss_handover in the original session with the same path (${h.handoff}). A pending retry opens no tab and sends no prompt. It can cancel only if custody is local and both the successor and its pane are gone. Check MonitorList and LoopList on both sides. Keep both session files; do not repeat commands.`;
}

function original({ s, me }: Runtime, h: PendingHandoff, id: string) {
	// Older entries have no file. The addressed monitor operation additionally checks the lease on the original file.
	return !!id && id === h.from && me() === id && !s.stopped && !s.closing && s.saved.pendingTransfer === h &&
		!!h.to && h.to !== id && !!h.pane && !!h.tab && (h.file !== undefined ? h.file === (s.file ?? null) : s.file?.endsWith(`_${id}.jsonl`));
}

export function releaseHeir({ guiDir }: Runtime, h: PendingHandoff, discardCarry: boolean) {
	if (heirOf(guiDir, h.from) === h.to) clearHeir(guiDir, h.from);
	if (discardCarry && readCarry(guiDir, h.to)?.from === h.from) endCarry(guiDir, h.to);
}

/** Only pi-todo-monitor knows which operation won. In the prepare/append gap its probe supplies the id, never the target: abort and receipt both check the saved address. */
export function recoverOffer(k: Runtime, h: PendingHandoff): PendingHandoff {
	const source = monitorSource(k.pi, 'handover', h.from);
	let transferId = h.transferId;
	if (transferId === undefined) {
		const probe = source.probe(!!h.preparing || !!h.returned || h.file === undefined);
		if (!probe.transferId) return h.preparing ? { ...h, preparing: undefined } : h;
		if (!h.preparing) throw new Error('A different monitor transfer is pending. Verify the original session branch.');
		transferId = probe.transferId;
	}
	const addressed = h.transferId === transferId ? h : { ...h, preparing: undefined, transferId };
	if (h.delivered) {
		try { source.receipt(h.to, transferId); return addressed; }
		catch { /* An absent receipt does not prove local ownership. Only an exact abort does. */ }
	}
	const why = source.abort(transferId, h.to);
	if (why) {
		// A claim may have won between the read and the abort.
		try { source.receipt(h.to, transferId); } catch (error) { throw new Error(`${why} ${String(error)}`); }
		return addressed;
	}
	return { ...h, preparing: undefined, transferId: undefined, returned: transferId };
}

/** Restore the source without depending on a broker connection at startup. Only a deliberate retry can end or commit this handover. */
export function resumeHandoff(k: Kit, id: string) {
	const h = k.s.saved.pendingTransfer;
	if (!h || k.s.handing) return;
	if (!k.s.file || !original(k, h, id)) return k.tell(unresolvedHandoff(h), 'error');
	try {
		const pending = recoverOffer(k, h);
		if (pending !== h) savePending(k, pending);
		if (!pending.transferId) releaseHeir(k, pending, false);
		const owner = pending.transferId ? `Session ${h.to} claimed the monitor transfer. Do not reopen its work.` : 'The original session retains custody.';
		k.tell(`${owner} ${unresolvedHandoff(pending)}`, 'warning');
	} catch (error) { k.tell(`${unresolvedHandoff(h)} ${String(error)}`, 'error'); }
}

/** Absence, uncertainty and a live retry are different. Never fall through from cancellation to opening a tab. */
export async function retryHandoff(k: Runtime, h: PendingHandoff, id: string, path: string) {
	const current = () => original(k, h, id) && k.s.isMain && h.handoff === path;
	if (!current()) throw new Error(unresolvedHandoff(h));
	let status: Awaited<ReturnType<typeof heirStatus>>;
	try { status = await heirStatus(k, { main: h.to, tab: h.tab, pane: h.pane }); }
	catch (error) { throw new Error(`${unresolvedHandoff(h)} ${String(error)}`); }
	if (!current()) throw new Error(unresolvedHandoff(h));
	if (status === 'unknown') throw new Error(`${unresolvedHandoff(h)} The broker and Herdr did not confirm the successor's status.`);
	if (status === 'live' && h.delivered && !h.preparing) return h;
	let pending: PendingHandoff;
	try { pending = recoverOffer(k, h); }
	catch (error) { throw new Error(`${unresolvedHandoff(h)} ${String(error)}`); }
	if (pending !== h) savePending(k, pending);
	if (status === 'live' && pending.delivered) return pending;
	if (pending.transferId) throw new Error(`${unresolvedHandoff(pending)} Session ${h.to} claimed the transfer. Locate that session; do not start another.`);
	releaseHeir(k, pending, status === 'gone');
	if (status === 'gone') {
		savePending(k, null);
		throw new Error(`Handover cancelled: session ${h.to} is gone and ${id} retains custody. No new tab opened. Check MonitorList and LoopList here before continuing.`);
	}
	throw new Error(`${unresolvedHandoff(pending)} The successor is still present. Verify its work with the tower.`);
}
