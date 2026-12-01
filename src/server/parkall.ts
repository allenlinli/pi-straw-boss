import type { ParkResult } from "../bridge.ts";
import type { Net, Unit } from "../net.ts";

// `/boss park all` and `/boss unpark all` (docs/how-it-works.md#park-and-unpark): the sb server asks every live main on this computer, in every workspace, to park or unpark its own
// subagents, through the bridge each session runs (bridge.ts `park`); each main does it in its own process, with its own record. A main whose bridge does not say it answers a park
// runs an older sb and is listed as skipped; one that says so and does not answer in time is listed as such. The answers are gathered in parallel.

export type ParkOp = "park" | "unpark";
/** One main's line of the answer. */
export interface MainPark { name: string; base: string; key: string; result?: Omit<ParkResult, "version" | "type" | "bridgeId" | "reqId">; skipped?: "older" | "unbound"; error?: string }
export interface ParkHub { parkable(key: string): boolean | undefined; park(key: string, op: ParkOp): Promise<ParkResult | undefined> }

const flat = (units: Unit[]): Unit[] => units.flatMap((u) => [u, ...flat(u.subs)]);
/** Every main of the net, with the label of its base. */
export const mainsOf = (net: Net) => net.bases.flatMap((b) => b.tabs.flatMap((t) => flat(t.units)).filter((u) => u.role === "main").map((u) => ({ name: u.name, base: b.label, key: u.key })));

/** Parks or unparks every main a fresh reading of the net shows (`read` binds the bridges to their units). */
export async function parkAll(op: ParkOp, { read, hub }: { read(): Promise<Net>; hub: ParkHub }): Promise<MainPark[]> {
	const mains = mainsOf(await read());
	return Promise.all(mains.map(async (m): Promise<MainPark> => {
		const can = hub.parkable(m.key);
		if (can === undefined) return { ...m, skipped: "unbound" };
		if (!can) return { ...m, skipped: "older" };
		const r = await hub.park(m.key, op).catch(() => undefined);
		if (!r) return { ...m, error: "no answer in time" };
		return { ...m, result: { count: r.count, names: r.names, skipped: r.skipped, failed: r.failed } };
	}));
}
