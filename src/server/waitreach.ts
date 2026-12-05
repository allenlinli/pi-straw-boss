import type { MainStatus } from "../link/kinds.ts";
import { restrictLabel, restrictOwner } from "../link/text.ts";

// Whether a link wait can reach a main on the device it waits on (field 2026-12-05: four waits to box 1 named no owner, box 1 had no live standing main in that workspace, so each went onto its boss list, where nobody on an
// unattended box looks, and the Mac read the ack as "told to a main there" for two hours). Read from what the device last said in its `unit-status` (`mains`, with each main's kind), never from a peer's text.

/** What the raiser's side knows of a device's mains: its last `unit-status` as the holder keeps it (holdview.ts `unitsSeen`), and whether its build sends each main's kind (`unit-status.kind` in its caps). */
export interface UnitsSeen { mains?: MainStatus[]; stale?: true }
const named = (m: MainStatus) => `${restrictOwner(m.name)} (${m.kind ? `${m.kind}, ` : ""}${restrictOwner(m.state) || "unknown"})`;
/** The mains a line names: four by name, kind and state, then how many more. */
export const mainsLine = (mains: MainStatus[]) => mains.slice(0, 4).map(named).join(", ") + (mains.length > 4 ? ` and ${mains.length - 4} more` : "");

/**
 * A wait that names no owner reaches the device's standing main, else its boss list. Refused when the device's fresh status lists its mains with their kinds and none is `standing`: the refusal names those mains and says to set
 * `owner`. A status that is missing, stale, empty, or from a build that sends no kinds says nothing, so the wait goes as before with a warning. Undefined: a standing main is there.
 */
export function standingReach(label: string, seen: UnitsSeen | undefined, caps: readonly string[]): { refuse: string } | { warn: string } | undefined {
	const at = restrictLabel(label), mains = seen?.mains ?? [];
	const unknown = !seen ? "it sent no unit status lately" : seen.stale ? "its last unit status is stale" : !mains.length ? "its unit status lists no mains this computer may see" : !caps.includes("unit-status.kind") ? "its build does not say each main's kind" : undefined;
	if (unknown) return { warn: `sb cannot tell whether ${at} has a live standing main (${unknown}): a wait with no owner goes to its standing main if one is live, else onto its boss list, where no main is told. Name an owner (waitsOn.owner) to reach a main for sure.` };
	if (mains.some((m) => m.kind === "standing")) return undefined;
	return { refuse: `${at} lists no live standing main, so a wait that names no owner would go onto its boss list, where no main is told. Set waitsOn.owner to the main there that should take it: ${mainsLine(mains)}.` };
}

/** A card's id as a peer names it (`W<n>`): anything else is no card id and is dropped. */
const CARD_ID = /^W\d{1,6}$/;
/** An older box's ack of a card (linkwaits.ts `toList` before `carded`): `told` with no owner, in exactly these words. Read for the raiser's line only; it decides nobody's right to act on the wait. */
const OLD_CARD_ACK = /^on the boss's list of .{1,120} \((W\d{1,6})\)$/u;
/**
 * Whether the other end's state says the wait is on its boss's list with no main told, and the card's id when it gave a well-formed one (`""` otherwise): the `carded` state of a build that lists `tower.carded`, or the `told`
 * an older build sent for a card. Undefined for any other state.
 */
export function cardedOf(wire: { state: string; owner: string }, text: string): string | undefined {
	if (wire.state === "carded") return CARD_ID.test(wire.owner) ? wire.owner : "";
	return wire.state === "told" && !wire.owner ? OLD_CARD_ACK.exec(text)?.[1] : undefined;
}
