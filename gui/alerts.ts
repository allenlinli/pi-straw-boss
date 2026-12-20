import type { Mark } from "../src/netdata.ts";
import type { Pending } from "../src/ask.ts";
import type { Base, Net, Unit } from "../src/net.ts";
import type { TrustAsk } from "../src/trust/types.ts";
import type { BossCard } from "./cardalerts.ts";
import { rankOf, unitsOf } from "./units.ts";
import { monitorNote } from "./unitstate.ts";
import { type WaitInfo, waitAlerts } from "./waits.ts";

export { rankOf };

// Only alert detection loads with the map. The first alert loads the queue, dialogs and HUD (overlay.ts, layer.ts).

/**
 * `closed`: a missing pane or a finished run clears its alert, even when the interactive channel stays live.
 * `unit`: the unit an alert of one of its monitors belongs to (its key is the monitor's own); its comms, terminal, and chat are the unit's.
 * `trust`: a project trust question (src/trust/): the folder's agents wait on it, and its key is the folder and the digest of what was asked. `wait`: a wait the tower recorded on the boss (waits.ts): `unit` is the tower, and the key is the workspace and the wait's id.
 */
export interface Alert { key: string; unit?: string; ws: string; name: string; role: string; mark: Mark; note?: string; at: number; /** When the unit took its present state (the server's activity reader; a trust question: its earliest agent). */ since?: number; pending?: Pending; gone?: boolean; closed?: boolean; trust?: TrustAsk; wait?: WaitInfo; /** A question beyond a unit's own (cardalerts.ts; Zen alone raises it). */ card?: BossCard }
/** The openings this page runs (deploy.ts): their trust question shows inline in the deploy panel, and is no alert here. */
export const ownOpenings = new Set<string>();
/** The unit an alert is about. */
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
/**
 * The alerts a new snapshot raises: a unit that started to wait on the user, and (after the first snapshot, so a page that opens on old
 * failures is not buzzed by them) one that failed or finished.
 */
export function arrivals(before: Map<string, Alert> | undefined, now: Map<string, Alert>): Alert[] {
	return [...now.values()].filter((a) => {
		const old = before?.get(a.key);
		return rankOf(a) === 0 ? !old || rankOf(old) !== 0 || old.mark !== a.mark : before !== undefined && old?.mark !== a.mark && (a.mark === "error" || a.mark === "done");
	});
}
