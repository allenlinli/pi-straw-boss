import type { Base, Net, Unit } from "../src/contracts/snapshot.ts";
export { rankOf, waitingOf } from "./attention.ts";

/** `sub`: a subagent of the tower, of a unit, or of another subagent. */
export interface Row { base: Base; unit: Unit | NonNullable<Base["tower"]>; sub: boolean }
/** Every unit of a net, base by base: the tower, the tabs' units, then the units outside the net, each before its subagents. */
export function unitsOf(net: Net): Row[] {
	const rows: Row[] = [];
	const add = (base: Base, unit: Row["unit"], sub: boolean) => (rows.push({ base, unit, sub }), unit.subs.forEach((s) => add(base, s, true)));
	for (const b of net.bases) [...(b.tower ? [b.tower] : []), ...b.tabs.flatMap((t) => t.units), ...b.outside].forEach((u) => add(b, u, false));
	return rows;
}
