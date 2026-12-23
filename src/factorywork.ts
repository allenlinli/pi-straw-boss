import { ASK_ROWS_EVENT, type AskRowsAnswerV1 } from "./asktypes.ts";
import { owedOf } from "./owed.ts";
import { pendingOffer } from "./pool/dispatch.ts";
import { holdsFor } from "./pool/lineage.ts";
import { handItem, readItem, readItems, readPools, updateItem } from "./pool/store.ts";
import { handOnTickets, heldTickets } from "./pool/tickets.ts";
import type { Kit } from "./state.ts";
import { snapshotOfBranch } from "./todo.ts";
import { isSnapshotV1 } from "./todo/replay.ts";

/** The ledger moves its own pool marks. Also account for reservations, offers and claims that have no ledger row yet. */
function reservations(dir: string, from: string) {
	const mine = (id: string) => holdsFor(dir, id, from);
	const items: { key: string; id: string; n?: number; offer?: string }[] = [];
	let tickets = false;
	for (const { key } of readPools(dir)) {
		tickets ||= heldTickets(dir, key, mine);
		for (const it of readItems(dir, key)) {
			if (it.state === "claimed" && it.claim && mine(it.claim.by)) items.push({ key, id: it.id, n: it.claim.n });
			if (it.state !== "open") continue;
			const offer = it.dispatch && pendingOffer(it.dispatch);
			if (offer ? mine(offer.to) : it.for && mine(it.for.session)) items.push({ key, id: it.id, offer: offer?.dlv });
		}
	}
	return { tickets, items };
}
export function heldWork({ pi, s, me, cfg, guiDir }: Kit) {
	const from = me(), branch = s.branch(), snapshot = snapshotOfBranch(branch);
	const tasks = isSnapshotV1(snapshot) ? snapshot.tasks : [];
	const open = tasks.filter(t => t.status !== "deleted" && t.status !== "completed");
	const replies = owedOf(branch, from, cfg.now()), { tickets, items } = reservations(guiDir, from);
	const asks: { rows?: AskRowsAnswerV1 } = {};
	pi.events.emit(ASK_ROWS_EVENT, asks);
	const decisions = asks.rows?.session === from ? asks.rows.rows.filter(r => r.mine).map(r => `${r.id} ${r.subject}`) : [];
	const held = [
		...open.map(t => `#${t.id} ${t.subject}`),
		...replies.map(r => `reply to ${r.from.id} (${r.id}): ${r.text}`),
		...decisions.map(d => `boss decision pending: ${d}`),
		...items.map(i => `${i.n ? "claim" : "offer"} ${i.id}`),
		...(tickets ? ["ticket claims"] : []),
	];
	return { from, tasks, ids: open.map(t => t.id), replies, items, tickets, held };
}
export type HeldWork = ReturnType<typeof heldWork>;

export function passReservations(dir: string, work: HeldWork, to: string, now: number) {
	const mine = (id: string) => holdsFor(dir, id, work.from);
	if (work.tickets) handOnTickets(dir, mine, to);
	for (const { key, id, n, offer } of work.items) {
		if (n) {
			const claim = readItem(dir, key, id)?.claim;
			if (claim?.n === n && mine(claim.by)) handItem(dir, key, id, n, to, now, claim.by);
		} else updateItem(dir, key, id, undefined, it => {
			if (it.state !== "open") return;
			const p = it.dispatch && pendingOffer(it.dispatch);
			if (p?.dlv !== offer || !(p ? mine(p.to) : it.for && mine(it.for.session))) return;
			return { ...it, ...(it.for && { for: { ...it.for, session: to } }), ...(it.dispatch && p && { dispatch: { ...it.dispatch, offers: it.dispatch.offers.map(o => o === p ? { ...o, to } : o) } }) };
		});
	}
}
