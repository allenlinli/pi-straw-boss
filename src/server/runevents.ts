import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bodyOf, fieldsOf } from "../header.ts";
import type { Pane, Session } from "../herdr.ts";
import { nameOf } from "../reach.ts";
import { slipsInText } from "../train/cars.ts";
import { readWaits } from "./linkwaits.ts";
import type { Slot } from "./record.ts";
import type { RunWho } from "./rungate.ts";
import { isManifest } from "./towergate.ts";
import { legacyRecord, readRun, settledOf } from "./towerrunstore.ts";
import { ensureDir, KEEP_MS, type QueuedEvent, readQueue, towerDir, writeDurable } from "./towerstore.ts";

// What a tower run took, as its tools read it (towers.ts `runToolFor`): the intercom events of the run's queue that the run took, each checked against the broker and Herdr before it binds anything. The header is the sender's own words
// written by the sender's code, so the server reads fields, never text. Kept out of towers.ts, which carries a line budget.

const phrase = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
export interface RunEventsDeps { slot: Slot; ws: string; who: RunWho; label: string; read(): Promise<{ sessions: Session[]; ps: Pane[] }>; /** An ally run: the ids of its device's messages it took. */ ally?: () => readonly string[] }
/**
 * An event the run took, as a tool call's acks read it (runtools.ts `turnAct`, `tower_reply`): its sender, and whether only what names it settles it, a car slip (a confirmed forward of it, a reply that names it) or a waits-on call (`waitsOn.event`,
 * a reply to its raiser): never another act in its turn.
 */
export interface Took { id: string; from?: string; slip: boolean; wait: boolean }
/** A main's `call_tower` that waits on a teammate device (docs/specs/2026-11-21-box-mac-waits.md §2.1), as its header says. */
export interface WaitEvent { id: string; from: { id: string; name?: string }; short: string; owner: string; what: string }

/** The waits-on events each run forwarded with `waitsOn.event` or answered with a `tower_reply` to its raiser, kept for the run's life (a restart forgets them, and the guard then names the event again). */
const handled = new Map<string, Set<string>>();
export const markHandled = (run: string, event: string) => {
	handled.set(run, (handled.get(run) ?? new Set()).add(event));
	for (const key of handled.keys()) if (handled.size > 200) handled.delete(key); else break;
};
/** The car slip events each run's forwards delivered (runtools.ts `forwarded`: a stamped send some session confirmed), apart from the ones it answered or let go (`handled`): only a delivered copy stands in for another (FWD-F002). */
const delivered = new Map<string, Set<string>>();
export const markDelivered = (run: string, event: string) => {
	delivered.set(run, (delivered.get(run) ?? new Set()).add(event));
	for (const key of delivered.keys()) if (delivered.size > 200) delivered.delete(key); else break;
};
const waitOf = (e: { id: string; from?: { id: string; name?: string }; text: string }): WaitEvent | undefined => {
	const f = fieldsOf(e.text);
	return f?.kind === "call_tower" && f["waits-on"] && f["waits-cancel"] !== "yes" && e.from ? { id: e.id, from: e.from, short: f["waits-on"], owner: f["waits-owner"] ?? "", what: f["waits-what"] ?? "" } : undefined;
};
/** A coordinator's car slip: a `call_tower` (why=shared) whose text carries a slip the integrator's door opens (runtools.ts `slipOf`), and no train manifest (whose slips are sb's own, towergate.ts). */
interface SlipCall { id: string; from: { id: string; name?: string }; app: string; tickets: string[]; heads: string[]; /** The text as a copy is compared: line ends and trailing blanks aside. */ body: string }
const slipCallOf = (e: { id: string; from?: { id: string; name?: string }; text: string }): SlipCall | undefined => {
	const f = fieldsOf(e.text), body = bodyOf(e.text);
	if (f?.kind !== "call_tower" || f.why !== "shared" || !e.from || isManifest(body)) return undefined;
	const slips = slipsInText(body);
	return slips.length ? { id: e.id, from: e.from, app: slips[0]!.app, tickets: slips.flatMap((s) => s.tickets), heads: slips.map((s) => s.head), body: body.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd()).join("\n").trim() } : undefined;
};

/** A car slip or a waits-on call (`Took`): the boss's being in a run does not settle it. */
export const namedOnly = (e: Pick<QueuedEvent, "id" | "from" | "text">): boolean => slipCallOf(e) !== undefined || waitOf(e) !== undefined;
/** The brief's lines for events that come back to a run: the ones a run that crashed may have handled, and the ones a run took and ended without acting on (runs.ts `finish`). */
export function returnFlags(events: readonly Pick<QueuedEvent, "flag">[]): string[] {
	const n = (flag: string) => events.filter((e) => e.flag === flag).length, crashed = n("crash"), returned = n("returned");
	return [
		...(crashed ? [`${crashed} event${crashed > 1 ? "s were" : " was"} possibly handled by a run that crashed: check before acting.`] : []),
		...(returned ? [`${returned} event${returned > 1 ? "s" : ""} came back from a run that ended without acting on ${returned > 1 ? "them" : "it"} or a handoff note: check what was done, then handle ${returned > 1 ? "them" : "it"}.`] : []),
	];
}

export function runEvents(d: RunEventsDeps) {
	const taken = () => readQueue(d.slot, d.ws).filter((e) => e.taken?.run === d.who.id && e.kind === "intercom" && e.from);
	/**
	 * A `tower_reply` answers, for the guard, the waits-on events it settled (runtools.ts `settles`: the one it names, or its turn's, sent to its raiser), never every waits-on call of the same raiser (MIDRUN-F003). A car slip is
	 * settled by a reply that names it (runtools.ts `slip`), one at a time (FWD-F004).
	 */
	const replied = (settled: readonly string[]) => taken().flatMap((e) => (settled.includes(e.id) && waitOf(e) ? [e.id] : [])).forEach((id) => markHandled(d.who.id, id));
	/**
	 * The sessions that sent this run a `call_tower` expecting an answer, among the events the run took: the header is the sender's own words, so each is checked against the broker and Herdr's pane token before it binds anything.
	 * An asker may be a main of any workspace on this computer; that is the only way a main outside this workspace becomes a target.
	 */
	const callers = () => new Set(taken().filter((e) => ((f) => f?.kind === "call_tower" && f.reply === "expected")(fieldsOf(e.text))).map((e) => e.from!.id));
	/**
	 * The live main named by id or name that an ask may be made for: a main of this tower's workspace, or a main of another workspace on this computer that called this run (`callers`).
	 * Throws when there is none, several, or it is neither; no other session is a target.
	 */
	const mainOf = async (query: string, byId = false) => {
		const net = await d.read(), named = net.sessions.filter((x) => x.id === query || (!byId && nameOf(x) === query));
		if (named.length !== 1) throw new Error(`${named.length ? "Several sessions are named" : "No live session is named or has the id"} "${query}"`);
		const pane = net.ps.find((p) => p.pane_id === named[0]!.herdrLocation?.paneId);
		if (pane?.tokens?.sb_role !== "main") throw new Error(`${query} is not a main of workspace ${d.label}: an ask for a main names one of its mains, or a main of another workspace that called this tower`);
		if (pane.workspace_id !== d.ws && !callers().has(named[0]!.id)) throw new Error(`${query} is not a main of workspace ${d.label}, and it did not call this tower in this run: an ask for a main of another workspace names one that did`);
		return { id: named[0]!.id, name: phrase(nameOf(named[0]!), 40) };
	};
	return {
		callers,
		mainOf,
		// Who asked this run for the work it sends a device: the one session that sent it a `call_tower` expecting an answer, if it is a live main (of this workspace or another on this computer). A second asker, or one that is no main, leaves it unknown.
		requester: async () => {
			const askers = callers();
			return askers.size === 1 ? mainOf([...askers][0]!, true).catch(() => undefined) : undefined;
		},
		// The `call_tower` events (why=shared) this run took: a car slip is forwarded by naming one, and the code stamps the sender the broker named for it (docs/specs/2026-11-07-train-workers.md §5.5).
		forwardEvent: (id: string) => {
			const event = taken().find((e) => e.id === id), fields = event && fieldsOf(event.text);
			return event && fields?.kind === "call_tower" && fields.why === "shared" ? { id: event.id, from: event.from!.id, text: event.text, at: Date.parse(event.at) } : undefined;
		},
		/** The waits-on calls this run took: `tower_send` names one by id and takes device, owner, what, and the raiser from it. */
		waitEvents: (): WaitEvent[] => taken().map(waitOf).filter((e) => e !== undefined),
		replied,
		/** An event this run took (`Took`), by its id: for an ally run one of its device's messages that it took (`ally`). */
		took: (id: unknown): Took | undefined => {
			if (typeof id !== "string") return undefined;
			if (d.who.kind === "ally") return d.ally?.().includes(id) ? { id, slip: false, wait: false } : undefined;
			// One that a call under way past `callGrace` parked is still the run's (runs.ts `graceOut`): its record names it.
			const e = readQueue(d.slot, d.ws).find((x) => x.id === id && x.taken?.run === d.who.id) ?? (readRun(d.slot, d.ws, d.who.id)?.events.includes(id) ? readQueue(d.slot, d.ws, true).find((x) => x.id === id) : undefined), intercom = e?.kind === "intercom";
			return e && { id, ...(e.from ? { from: e.from.id } : {}), slip: intercom && slipCallOf(e) !== undefined, wait: intercom && waitOf(e) !== undefined };
		},
		/** The older copies of a car slip this run took, from its sender with its text: a forward of the slip settles them too, as the tower_done guard lets them go (`unforwardedSlip`, same-slip). */
		copiesOf: (id: string): string[] => {
			const slips = taken().flatMap((e) => ((c) => (c ? [c] : []))(slipCallOf(e))), at = slips.findIndex((c) => c.id === id), c = slips[at];
			return c ? slips.slice(0, at).filter((x) => x.from.id === c.from.id && x.body === c.body).map((x) => x.id) : [];
		},
	};
}

/**
 * The `tower_done` guard (§2.1): the first waits-on event the run took that it neither forwarded with `waitsOn.event` nor answered with `tower_reply` to its raiser, read from the recorded header. It lets go of one (and logs why,
 * BMWR-F003) whose wait the ledger holds already (a restart forgot the forward), whose raiser withdrew it in a `call_tower` this run took too, or whose raiser is no longer live (`live`, when the broker answered): nobody is left to
 * forward it for, and a run that cannot end is held twice for the run's whole time.
 */
export function unforwardedWait(slot: Slot, ws: string, run: string, live?: ReadonlySet<string>, log?: (event: string, facts: Record<string, string>) => void): WaitEvent | undefined {
	const done = handled.get(run), acted = ((r) => (r ? settledOf(r) : new Set<string>()))(readRun(slot, ws, run)), took = readQueue(slot, ws).filter((e) => e.taken?.run === run && e.kind === "intercom");
	const recorded = new Set(readWaits(slot, ws).entries.flatMap((w) => (w.event ? [w.event] : [])));
	const cancels = took.map((e) => ((f) => (f?.kind === "call_tower" && f["waits-on"] && f["waits-cancel"] === "yes" && e.from ? `${e.from.id}\n${f["waits-on"]}` : undefined))(fieldsOf(e.text)));
	for (const [i, e] of took.entries()) {
		const w = done?.has(e.id) || acted.has(e.id) ? undefined : waitOf(e);
		if (!w) continue;
		const withdrawn = cancels.slice(i + 1).includes(`${w.from.id}\n${w.short}`); // only a cancel after the wait withdraws it (BMWR2-F003)
		const why = recorded.has(e.id) ? "recorded" : withdrawn ? "withdrawn" : live?.size && !live.has(w.from.id) ? "raiser-gone" : undefined;
		if (!why) return w;
		markHandled(run, e.id);
		log?.("wait-guard-released", { workspace: ws, run, event: e.id, why });
	}
	return undefined;
}

/**
 * The `tower_done` guard of a car slip (the forward loss of 2026-11-29: a run's forward failed and the tower_done of the same turn ended it as "forwarded"): the refusal for the first car slip the run took that the code neither delivered
 * (the door of `boss_open_main`, or a `tower_reply`/`tower_send` with `forward` that its target confirmed, confirmsend.ts) nor answered with a `tower_reply` to its sender that names it (`slip`). It lets go of one, logged, whose sender is no longer live (`live`, when
 * the broker answered), or for which a newer copy from the same sender with the same text was delivered (a corrected slip is no copy, FWD-F002). What the run's calls settled is on its record (`acted`, kept by runs.ts), so a restart
 * forgets none of it; only a record of a build before that (no `acted`) lets go of a slip the run took before this server started (`startedAt`), whose marks lived in that server's memory (MIDRUN-F005).
 */
export function unforwardedSlip(slot: Slot, ws: string, run: string, o: { live?: ReadonlySet<string>; startedAt?: number; log?: (event: string, facts: Record<string, string>) => void } = {}): string | undefined {
	const took = readQueue(slot, ws).filter((e) => e.taken?.run === run && e.kind === "intercom").flatMap((e: QueuedEvent) => ((c) => (c ? [{ c, at: Date.parse(e.taken!.at) }] : []))(slipCallOf(e)));
	const sent = (id: string) => delivered.get(run)?.has(id) === true, settled = (id: string) => sent(id) || handled.get(run)?.has(id) === true, rec = readRun(slot, ws, run), acted = rec ? settledOf(rec) : new Set<string>();
	for (const [i, { c, at }] of took.entries()) {
		if (settled(c.id)) continue;
		const copied = took.slice(i + 1).some(({ c: d }) => sent(d.id) && d.from.id === c.from.id && d.body === c.body);
		if (!copied && acted.has(c.id)) continue;
		const why = copied ? "same-slip" : o.live?.size && !o.live.has(c.from.id) ? "sender-gone" : (!rec || legacyRecord(rec)) && o.startedAt !== undefined && at < o.startedAt ? "restart" : undefined;
		if (why) {
			markHandled(run, c.id);
			o.log?.("slip-guard-released", { workspace: ws, run, event: c.id, why });
			continue;
		}
		o.log?.("slip-guard-held", { workspace: ws, run, event: c.id });
		const name = phrase(c.from.name ?? c.from.id, 40) || c.from.id;
		return `Car slip ${c.tickets.map((t) => phrase(t, 40)).join(", ")} (${phrase(c.app, 40)}, head ${c.heads[0]!.slice(0, 12)}) from ${name} came in event ${c.id}, and no integrator took it from this run: forward it with boss_open_main {role: "integrator", request: the slip as it came, sender: "${c.from.id}"} (where the door names the integrators but opens none, with tower_reply to one of them and forward: "${c.id}"), or tell ${name} why it does not go with tower_reply {to: "${c.from.id}", slip: "${c.id}", message}, then call tower_done again`;
	}
	return undefined;
}

// The sessions that confirmed a forward of a car slip (MIDRUN-F002): a forward of the same event to several sessions that reached some of them is no forward, and the next one, in this run or the next, goes to the others only. `forwards.json` in the
// service's folder, kept 24 h.
const FORWARDS = "forwards.json";
type Confirmed = { event: string; to: string; at: number };
const readConfirmed = (slot: Slot, ws: string, now: number): Confirmed[] => {
	try {
		const found = (JSON.parse(readFileSync(join(towerDir(slot, ws), FORWARDS), "utf8")) as { entries?: Confirmed[] }).entries;
		return Array.isArray(found) ? found.filter((e) => typeof e?.event === "string" && typeof e.to === "string" && typeof e.at === "number" && now - e.at <= KEEP_MS) : [];
	} catch { return []; }
};
export const confirmedOf = (slot: Slot, ws: string, event: string, now: number): Set<string> => new Set(readConfirmed(slot, ws, now).filter((e) => e.event === event).map((e) => e.to));
export function addConfirmed(slot: Slot, ws: string, event: string, to: readonly string[], now: number): void {
	const kept = readConfirmed(slot, ws, now), had = new Set(kept.filter((e) => e.event === event).map((e) => e.to)), fresh = [...new Set(to)].filter((x) => !had.has(x));
	if (!fresh.length) return;
	ensureDir(towerDir(slot, ws));
	writeDurable(join(towerDir(slot, ws), FORWARDS), { entries: [...kept, ...fresh.map((x) => ({ event, to: x, at: now }))] });
}
