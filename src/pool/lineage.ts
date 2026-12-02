import { heirOf } from "../carry.ts";
import { closeoutOf } from "../closeout.ts";
import { readRecords } from "../roles.ts";
import { idOfFile, LINEAGE_STEPS } from "../stragglerscan.ts";
import { withHistory } from "./rule.ts";
import { readItems, readPools, updateItem } from "./store.ts";

// The lineage head of a claim's holder (docs/specs/2026-12-02-todo-pool.md, Terms): the session reached from it by following role records' `handedOver.to` (boss_handover, boss_rotate), a handover's heir mark while
// the record is not written yet (§5 G5), and a close-out taken by an adopt (the straggler spec's lineage read forwards), at most 8 steps. No claim is rewritten at a handover: the head holds it.

export function lineageHead(stateDir: string, session: string): string {
	let records: ReturnType<typeof readRecords> | undefined;
	const handedTo = (id: string) => (records ??= readRecords(stateDir)).find((r) => idOfFile(r.record.file) === id)?.record.handedOver?.to;
	const adopter = (id: string) => ((c) => (c?.record.taken?.how === "adopt" ? c.record.taken.by : undefined))(closeoutOf(stateDir, id));
	let at = session;
	for (let step = 0; step < LINEAGE_STEPS; step++) {
		const next = heirOf(stateDir, at) ?? handedTo(at) ?? adopter(at);
		if (!next || next === at) break;
		at = next;
	}
	return at;
}
/** Whether `session` holds what `holder` claimed: it is the head of the holder's lineage (the holder itself when it never handed over). */
export const holdsFor = (stateDir: string, holder: string, session: string) => lineageHead(stateDir, holder) === session; // only the head: a holder that handed over holds nothing (review F004)
/** A main that handed over and now closes on purpose (its role record, and with it `handedOver.to`, goes): its claims move to its successor's lineage head under each item's lock, so the successor keeps them (review F001). */
export function handOnClaims(stateDir: string, from: string, to: string, now: number): void {
	const head = lineageHead(stateDir, to);
	for (const { key } of readPools(stateDir)) for (const it of readItems(stateDir, key)) if (it.state === "claimed" && it.claim?.by === from) updateItem(stateDir, key, it.id, it.claim.n, (x) => ({ ...x, claim: { ...x.claim!, by: head }, history: withHistory(x, { at: now, what: "handed on", n: x.claim!.n, by: head }) }));
}
