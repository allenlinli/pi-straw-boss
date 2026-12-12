import type { WorkRecord } from "@weihung1017/work-store/rules";
import { isScript, type Item } from "./rule.ts";

/** Store facts, not fields of a task. A move, a wait on a car or the free text of a return cannot request a tracker write. */
export interface PromotionFacts {
	restricted?: true;
	pending?: true;
	boss?: true;
	car?: true;
	returned?: true;
	available?: number;
}

export function promotionView(r: WorkRecord): Pick<Item, "promotion"> {
	const sb = r.ext?.sb;
	const promotion: PromotionFacts = {};
	if (r.local.reach !== undefined) promotion.restricted = true;
	if (sb?.promoting !== undefined) promotion.pending = true;
	if (sb?.promoteRequested === true) promotion.boss = true;
	if (r.local.cars?.length) promotion.car = true;
	if (sb?.returnedWork === true) promotion.returned = true;
	if (typeof sb?.available === "number") promotion.available = sb.available;
	return Object.keys(promotion).length ? { promotion } : {};
}

/** Clearing the deadline must not turn time parked into age. An early clear makes the item available now. */
export function unpark(it: Item, now: number) {
	return it.until === undefined ? {} : { promotion: { ...it.promotion, available: Math.min(it.until, now) } };
}

export function promotionFields(it: Item) {
	return { ...(it.promotion?.returned && { returnedWork: true }), ...(it.promotion?.available !== undefined && { available: it.promotion.available }) };
}

export function excluded(it: Item): string | undefined {
	if (it.promotion?.restricted || it.dispatch) return "offered work stays private";
	if (it.state === "done" || it.state === "dropped") return `the item ended ${it.state}`;
	if (it.kind === "standing") return "standing work stays in the pool";
	if (it.source || it.task.metadata?.ticket !== undefined || it.claim?.ticketed) return "the item already has a ticket";
	if (it.from || it.foreign || it.holder || it.forUser !== undefined) return "the item is not this pool's to promote";
	if (it.promotion?.pending) return "a prior promotion is in progress or unconfirmed. Check the tracker; do not create another ticket";
	return undefined;
}

const DAY = 24 * 60 * 60_000;
/** The time-block move rule is separate. D7 ages open and held work only from the end of the block. */
export function promotionDue(it: Item, now: number, bound: boolean) {
	if (excluded(it)) return;
	const aged = now - Math.max(it.posted.at, it.until ?? 0, it.promotion?.available ?? 0) >= DAY;
	if (!bound) return aged ? "unbound" : undefined;
	if (it.promotion?.boss) return "the boss requested it";
	if (it.promotion?.returned) return "work returned after import or close-out";
	if (it.promotion?.car) return "car slip";
	if (it.away && it.device?.worker) return "pushed with a worker";
	return aged ? "24 hours" : undefined;
}

/** Same order at delivery and immediately before T5. A script or device is not a session. D10 has no tower fallback. */
export function promotionRecipient(it: Item, bound: boolean, head: (session: string) => string, live: ReadonlySet<string>) {
	const holder = bound && it.state === "claimed" && it.claim && !isScript(it.claim.by) ? head(it.claim.by) : undefined;
	if (holder && live.has(holder)) return holder;
	const poster = it.posted.by.startsWith("session:") ? head(it.posted.by.slice(8)) : undefined;
	return poster && live.has(poster) ? poster : undefined;
}

export const promotionKey = (key: string, id: string, bound: boolean) => `${bound ? "promote" : "unbound"}:${key}:${id}`;
