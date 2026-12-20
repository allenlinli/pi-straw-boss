import type { Pending } from "../src/ask.ts";
import type { Base, Net, Unit } from "../src/contracts/snapshot.ts";
import type { Mark } from "../src/netdata.ts";
import type { TrustAsk } from "../src/trust/types.ts";
import type { BossCard } from "./cardalerts.ts";
import { waitAlerts, type WaitInfo } from "./waitalerts.ts";
import { unitsOf } from "./units.ts";
import { monitorNote } from "./unitstate.ts";
export { arrivals, rankOf } from "./attention.ts";
export { waitAlerts, type WaitInfo };

// Only detection loads with the map. The first alert loads the queue, dialogs and HUD.
/** A missing pane or finished run is `closed`. A monitor owns its key but uses its `unit` for comms, terminal and chat.
 * Trust uses folder and digest; a tower wait uses workspace and wait id. */
export interface Alert { key: string; unit?: string; ws: string; name: string; role: string; mark: Mark; note?: string; at: number; /** When the unit took its present state (the server's activity reader; a trust question: its earliest agent). */ since?: number; pending?: Pending; gone?: boolean; closed?: boolean; trust?: TrustAsk; wait?: WaitInfo; /** A question beyond a unit's own (cardalerts.ts; Zen alone raises it). */ card?: BossCard }
/** The openings this page runs (deploy.ts): their trust question shows inline in the deploy panel, and is no alert here. */
export const ownOpenings = new Set<string>();
export const unitOf = (a: Alert) => a.unit ?? a.key;

/** Every unit of a net that can raise an alert (agents, subagents, towers, and the units outside the net), by key, and each monitor of theirs that failed or went quiet. */
export function alertsOf(net: Net, at: number): Map<string, Alert> {
	const out = new Map<string, Alert>();
	for (const { base: b, unit } of unitsOf(net)) {
		// `pending` is always set, so a refreshed alert drops a question that is gone.
		const x: Partial<Unit> = unit, role = x.role ?? "tower";
		out.set(x.key!, { key: x.key!, ws: b.id, name: x.name!, role, mark: x.mark!, note: x.note, at, since: x.since, pending: x.pending, closed: !x.control || Boolean(x.ended) });
		for (const w of waitAlerts(b.id, unit as Base["tower"], at)) out.set(w.key, w); // only a tower carries a service with waits
		// One alert per failed monitor, while its session lists it; a monitor that ran again under the same id is a new one (`at`).
		for (const mo of x.monitors ?? []) if (mo.status === "error" || mo.status === "stale") {
			const key = `${x.key}\u001fmonitor:${mo.id}:${mo.at}`;
			out.set(key, { key, unit: x.key!, ws: b.id, name: x.name!, role, mark: "error", note: monitorNote(mo.status, mo.what), at });
		}
	}
	for (const t of net.trust ?? []) if (!(t.opening && ownOpenings.has(t.opening))) ((key) => out.set(key, { key, ws: "", name: t.folder.split(/[\\/]/).filter(Boolean).at(-1) ?? t.folder, role: t.agents[0]?.role ?? "none", mark: "waiting", at, since: t.agents.length ? Math.min(...t.agents.map((g) => g.at)) : undefined, trust: t }))(`trust\u001f${t.folder}\u001f${t.digest}`);
	return out;
}
