import { randomBytes } from "node:crypto";
import { CanonError } from "../link/canon.ts";
import { pushBody, pushed, type PushBody } from "../link/pool.ts";
import type { Item } from "./rule.ts";
import { poolLinks, readItems, updateItem } from "./store.ts";

export interface PushRequest {
	stateDir: string; key: string; id: string; now: number;
	target: { team: string; device: string; label: string };
	ask?: string; allow?: (it: Item) => boolean;
}

/** A missing binding does not rule out a tracker write while creation is still unconfirmed. */
export const ticketBlocksTransfer = (it: Item): boolean => !!it.source || !!it.promotion?.pending;

/** Check the same open item we reserve. A refused body must leave neither a device holder nor a pending push. */
export function reservePush(o: PushRequest, pull?: { refuse(it: Item): string | undefined }) {
	const { stateDir, key, now } = o, pushId = randomBytes(16).toString("hex");
	let body: PushBody | undefined;
	const next = updateItem(stateDir, key, o.id, undefined, it => {
		if (it.dispatch || ticketBlocksTransfer(it)) return;
		if (pull ? it.for || it.from || it.device || it.kind !== "once" : it.claim) return;
		try {
			body = pushBody(it, o.ask, { pool: readItems(stateDir, key), now, who: it.for?.session, link: poolLinks(stateDir, key) });
		} catch (error) {
			if (pull && error instanceof CanonError) return; // The peer gets the same refusal as for any unavailable item.
			throw error;
		}
		if (!body || pull?.refuse(it) || (o.allow && !o.allow(it))) return;
		const out = pushed(it, { ...o.target, pushId, now, ask: o.ask });
		return pull ? { ...out, away: { ...out.away!, autoPull: true } } : out;
	});
	return next && body ? { next, body, pushId } : undefined;
}
