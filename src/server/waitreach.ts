import type { MainStatus } from "../link/kinds.ts";
import { restrictLabel, restrictOwner } from "../link/text.ts";

// Whether a link wait can reach a main on the device it waits on (field 2026-12-05: four waits to box 1 named no owner, box 1 had no live standing main in that workspace, so each went onto its boss list, where nobody on an
// unattended box looks, and the Mac read the ack as "told to a main there" for two hours). Read from what the device last said in its `unit-status` (`mains`, with each main's kind), never from a peer's text.

/** What the raiser's side knows of a device's mains: its last `unit-status` as the holder keeps it (holdview.ts `unitsSeen`), and whether its build sends each main's kind (`unit-status.kind` in its caps). */
export interface UnitsSeen { mains?: readonly MainStatus[]; stale?: true }
const named = (m: MainStatus) => `${restrictOwner(m.name)} (${m.kind ? `${m.kind}, ` : ""}${restrictOwner(m.state) || "unknown"})`;
/** The mains a line names: four by name, kind and state, then how many more. */
export const mainsLine = (mains: readonly MainStatus[]) => mains.slice(0, 4).map(named).join(", ") + (mains.length > 4 ? ` and ${mains.length - 4} more` : "");

/**
 * A wait that names no owner reaches the device's standing main, else its boss list. Never refused: a box's `mains` lists only the mains its ally runs opened for this computer (unitstop.ts `mainsFor`), and only a controller's own
 * unless it is an admin, so a live standing main may be missing from it (review R-F001). A fresh status with kinds and no standing main warns with the mains it shows; a status that is missing, stale, empty, or from a build that
 * sends no kinds warns that sb cannot tell. Undefined: a standing main is there.
 */
export function standingReach(label: string, seen: UnitsSeen | undefined, caps: readonly string[]): { warn: string } | undefined {
	const at = restrictLabel(label), mains = seen?.mains ?? [];
	const unknown = !seen ? "it sent no unit status lately" : seen.stale ? "its last unit status is stale" : !mains.length ? "its unit status lists no mains this computer may see" : !caps.includes("unit-status.kind") ? "its build does not say each main's kind" : undefined;
	if (unknown) return { warn: `sb cannot tell whether ${at} has a live standing main (${unknown}): a wait with no owner goes to its standing main if one is live, else onto its boss list, where no main is told. Name an owner (waitsOn.owner) to reach a main for sure.` };
	if (mains.some((m) => m.kind === "standing")) return undefined;
	return { warn: `${at} shows no standing main among the mains it lists for this computer (only those its ally runs opened for this computer): ${mainsLine(mains)}. A wait with no owner goes to its standing main if one is live, else onto its boss list, where no main is told. Set waitsOn.owner to the main there that should take it.` };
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

/** How long an out wait may stay open, told, or carded since its last state change before its raiser hears it once (field 2026-12-05: two hours of silence). */
export const NUDGE_MS = 15 * 60_000;
const KINDS = new Set(["coordinator", "integrator", "releaser", "standing", "train"]), STATES = new Set(["idle", "working", "blocked", "done", "unknown"]);
/** A main as the raiser's line says it: its kind and state in the words this build knows, never a name a peer wrote. */
const asSaid = (m: MainStatus) => `${KINDS.has(m.kind ?? "") ? m.kind : "main"} ${STATES.has(m.state) ? m.state : "unknown"}`;
/**
 * The one line an out wait's raiser gets when it is stuck (`NUDGE_MS`): its state, how long, the device, and from the device's fresh status the told main's state and kind (matched by the name the other end gave, which the line
 * never shows), else its mains' states. `w`: the out wait as the ledger holds it; `heldBy` is peer text, used here only to find the main and the card's id.
 */
export function nudgeText(w: { n: number; kind: string; what: string; label: string; short: string; state: string; heldBy?: string }, minutes: number, mains: MainStatus[] | undefined): string {
	const label = restrictLabel(w.label), card = /\((W\d{1,6})\)$/.exec(w.heldBy ?? "")?.[1];
	const said = w.state === "carded" ? `on ${label}'s boss list${card ? ` (card ${card})` : ""}, no main told` : w.state === "told" ? "told to a main there" : `open, with no state back from ${label}`;
	const fold = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " "), told = w.state === "told" && w.heldBy ? mains?.filter((m) => fold(m.name) === fold(w.heldBy!)) : undefined;
	const there = !mains ? "Its mains' state is not known here (no fresh unit status)." : told?.length === 1 ? `The main told there is ${STATES.has(told[0]!.state) ? told[0]!.state : "unknown"}${KINDS.has(told[0]!.kind ?? "") ? `, a ${told[0]!.kind} main` : ""}.` : mains.length ? `Its mains there: ${mains.slice(0, 4).map(asSaid).join(", ")}${mains.length > 4 ? ` and ${mains.length - 4} more` : ""}.` : "Its status lists no main this computer may see.";
	return `${label} (${w.short}): your ${w.kind === "question" ? "question" : "wait"} L${w.n} (${w.what}) is still ${said}, ${minutes} min after its last change, and no main there took it. ${there} Reach ${label}'s people another way, raise it again with an owner, or withdraw it (call_tower why milestone, waitsOn {device: "${w.short}", cancel: true, wait: "L${w.n}"}).`;
}
