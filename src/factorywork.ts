import { ASK_ROWS_EVENT, type AskRowsAnswerV1 } from "./asktypes.ts";
import { owedOf } from "./owed.ts";
import { pendingOffer } from "./pool/dispatch.ts";
import { holdsFor, lineageOf } from "./pool/lineage.ts";
import { FOR_MS, type Item } from "./pool/rule.ts";
import { handItem, readItem, readItems, readPools, updateItem } from "./pool/store.ts";
import { handOnTickets, heldTickets } from "./pool/tickets.ts";
import type { Kit } from "./state.ts";
import { snapshotOfBranch } from "./todo.ts";
import { isSnapshotV1 } from "./todo/replay.ts";

/** The ledger moves its own pool marks. Also account for reservations, offers and claims that have no ledger row yet. */
function unplaced(it: Item, mine: (holder: string) => boolean) {
	return it.kind === "once" && !it.dispatch && !it.device && !it.away && !it.source && !it.for && !it.forUser && it.posted.by.startsWith("session:") && mine(it.posted.by.slice(8));
}
function reservations(dir: string, from: string) {
	const memo = {}, mine = (id: string) => id === from || lineageOf(dir, id, memo).at(-1) === from;
	const items: ({ key: string; id: string } & ({ kind: "claim"; n: number } | { kind: "offer"; offer?: string } | { kind: "post" }))[] = [];
	let tickets = false;
	for (const { key } of readPools(dir)) {
		tickets ||= heldTickets(dir, key, mine);
		for (const it of readItems(dir, key)) {
			if (it.state === "claimed" && it.claim && mine(it.claim.by)) items.push({ key, id: it.id, kind: "claim", n: it.claim.n });
			if (it.state !== "open") continue;
			const offer = it.dispatch && pendingOffer(it.dispatch);
			if (offer ? mine(offer.to) : it.for && mine(it.for.session)) items.push({ key, id: it.id, kind: "offer", offer: offer?.dlv });
			else if (unplaced(it, mine)) items.push({ key, id: it.id, kind: "post" });
		}
	}
	return { tickets, items };
}
export function pendingDecisions(pi: Kit["pi"], session: string) {
	const asks: { rows?: AskRowsAnswerV1 } = {};
	pi.events.emit(ASK_ROWS_EVENT, asks);
	return asks.rows?.session === session ? asks.rows.rows.filter(r => r.mine).map(r => `${r.id} ${r.subject}`) : [];
}
/** Ledger moves preserve dependency edges. Include the settled neighbours in either direction, transitively, but never count them as work still held. */
function connected(tasks: { id: number; status: string; blockedBy?: unknown }[], open: { id: number }[]) {
	const edges = new Map(tasks.filter(t => t.status !== "deleted").map(t => [t.id, [] as number[]]));
	for (const t of tasks) if (edges.has(t.id) && Array.isArray(t.blockedBy)) for (const dep of t.blockedBy) {
		if (!edges.has(dep)) continue;
		edges.get(t.id)!.push(dep); edges.get(dep)!.push(t.id);
	}
	const selected = new Set(open.map(t => t.id));
	for (const id of selected) for (const n of edges.get(id)!) selected.add(n);
	return [...selected].sort((a, b) => a - b);
}
export function heldWork({ pi, s, me, cfg, guiDir }: Kit) {
	const from = me(), branch = s.branch(), snapshot = snapshotOfBranch(branch);
	const tasks = isSnapshotV1(snapshot) ? snapshot.tasks : [];
	const open = tasks.filter(t => t.status !== "deleted" && t.status !== "completed");
	const replies = owedOf(branch, from, cfg.now()), { tickets, items } = reservations(guiDir, from);
	const decisions = pendingDecisions(pi, from);
	const held = [
		...open.map(t => `#${t.id} ${t.subject}`),
		...replies.map(r => `reply to ${r.from.id} (${r.id}): ${r.text}`),
		...decisions.map(d => `boss decision pending: ${d}`),
		...items.map(i => `${i.kind} ${i.id}`),
		...(tickets ? ["ticket claims"] : []),
	];
	return { from, tasks, ids: connected(tasks, open), replies, items, tickets, held };
}
export type HeldWork = ReturnType<typeof heldWork>;

export function passReservations(dir: string, work: HeldWork, to: string, now: number) {
	const mine = (id: string) => holdsFor(dir, id, work.from);
	if (work.tickets) handOnTickets(dir, mine, to);
	for (const item of work.items) {
		const { key, id } = item;
		if (item.kind === "claim") {
			const claim = readItem(dir, key, id)?.claim;
			if (claim?.n === item.n && mine(claim.by)) handItem(dir, key, id, item.n, to, now, claim.by);
		} else updateItem(dir, key, id, undefined, it => {
			if (it.state !== "open") return;
			if (item.kind === "post") return unplaced(it, mine) ? { ...it, for: { session: to, until: now + FOR_MS } } : undefined;
			const p = it.dispatch && pendingOffer(it.dispatch);
			if (p?.dlv !== item.offer || !(p ? mine(p.to) : it.for && mine(it.for.session))) return;
			return { ...it, ...(it.for && { for: { ...it.for, session: to } }), ...(it.dispatch && p && { dispatch: { ...it.dispatch, offers: it.dispatch.offers.map(o => o === p ? { ...o, to } : o) } }) };
		});
	}
}
