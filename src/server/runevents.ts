import { bodyOf, fieldsOf } from "../header.ts";
import type { Pane, Session } from "../herdr.ts";
import { nameOf } from "../reach.ts";
import { slipsInText } from "../train/cars.ts";
import { readWaits } from "./linkwaits.ts";
import type { Slot } from "./record.ts";
import type { RunWho } from "./rungate.ts";
import { isManifest } from "./towergate.ts";
import { type QueuedEvent, readQueue } from "./towerstore.ts";

// What a tower run took, as its tools read it (towers.ts `runToolFor`): the intercom events of the run's queue that the run took, each checked against the broker and Herdr before it binds anything. The header is the sender's own words
// written by the sender's code, so the server reads fields, never text. Kept out of towers.ts, which carries a line budget.

const phrase = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
export interface RunEventsDeps { slot: Slot; ws: string; who: RunWho; label: string; read(): Promise<{ sessions: Session[]; ps: Pane[] }> }
/**
 * The tools whose success in the turn an event started counts as acting on that event (the run's extension sends the event that started the turn with every call, runmode.ts `turnStarter`): a send or a reply, a main opened, closed
 * or revived, a call to another tower, an escalation, a request a teammate's box ran, a write to the tower's memory. Reading the board, the memory, a list, or a file is no act.
 */
const ACTS = new Set(["tower_send", "tower_reply", "boss_open_main", "boss_close_main", "call_tower", "ally_escalate"]);
const acting = (name: string, args: Record<string, unknown>) => ACTS.has(name) || (name === "tower_memory" && args.op !== "read") || (name === "boss_revive_main" && args.action === "revive") || (name === "link_request" && args.phase === "run");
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

/** A car slip or a waits-on call: settled only by what names it, as the tower_done guards count it (below), never by another act in its turn or a plain reply to its sender. */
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
	/** A `tower_reply` to a raiser answers its waits-on events in this run: the guard lets the run end. A car slip is settled by a reply that names it (runtools.ts `slip`), one at a time (FWD-F004). */
	const replied = (to: string) => taken().flatMap((e) => (e.from?.id === to && waitOf(e) ? [e.id] : [])).forEach((id) => markHandled(d.who.id, id));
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
		/**
		 * The events a tool call that succeeded settled, among the ones this run took: the run keeps them on its record (runs.ts `acted`), and its end hands none of them to another run, whatever the end. An act in the turn an event
		 * started settles that event, and a `tower_reply` what its target sent; a car slip and a waits-on call are settled only as the tower_done guards count them: a forward its target confirmed (an older copy of that slip with it),
		 * a reply that names the slip, `waitsOn.event`, a reply to the raiser. An ally run's events are its device's messages, which only an act in their own turn settles.
		 */
		settles: (name: string, args: Record<string, unknown>, turn: unknown, details: unknown): string[] => {
			const to = name === "tower_reply" ? (details as { to?: unknown } | undefined)?.to : undefined;
			if (typeof to === "string") replied(to);
			if (d.who.kind === "ally") return typeof turn === "string" && acting(name, args) ? [turn] : [];
			const took = taken(), run = d.who.id, sent = (id: string) => delivered.get(run)?.has(id) === true;
			return took.flatMap((e, i) => {
				const slip = slipCallOf(e);
				if (slip) return sent(e.id) || handled.get(run)?.has(e.id) || took.slice(i + 1).some((x) => sent(x.id) && x.from?.id === e.from?.id && slipCallOf(x)?.body === slip.body) ? [e.id] : [];
				if (waitOf(e)) return handled.get(run)?.has(e.id) ? [e.id] : [];
				return (turn === e.id && acting(name, args)) || (to !== undefined && to === e.from?.id) ? [e.id] : [];
			});
		},
	};
}

/**
 * The `tower_done` guard (§2.1): the first waits-on event the run took that it neither forwarded with `waitsOn.event` nor answered with `tower_reply` to its raiser, read from the recorded header. It lets go of one (and logs why,
 * BMWR-F003) whose wait the ledger holds already (a restart forgot the forward), whose raiser withdrew it in a `call_tower` this run took too, or whose raiser is no longer live (`live`, when the broker answered): nobody is left to
 * forward it for, and a run that cannot end is held twice for the run's whole time.
 */
export function unforwardedWait(slot: Slot, ws: string, run: string, live?: ReadonlySet<string>, log?: (event: string, facts: Record<string, string>) => void): WaitEvent | undefined {
	const done = handled.get(run), took = readQueue(slot, ws).filter((e) => e.taken?.run === run && e.kind === "intercom");
	const recorded = new Set(readWaits(slot, ws).entries.flatMap((w) => (w.event ? [w.event] : [])));
	const cancels = took.map((e) => ((f) => (f?.kind === "call_tower" && f["waits-on"] && f["waits-cancel"] === "yes" && e.from ? `${e.from.id}\n${f["waits-on"]}` : undefined))(fieldsOf(e.text)));
	for (const [i, e] of took.entries()) {
		const w = done?.has(e.id) ? undefined : waitOf(e);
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
 * the broker answered), for which a newer copy from the same sender with the same text was delivered (a corrected slip is no copy, FWD-F002), or that the run took before this server started (`startedAt`): the marks live in memory.
 */
export function unforwardedSlip(slot: Slot, ws: string, run: string, o: { live?: ReadonlySet<string>; startedAt?: number; log?: (event: string, facts: Record<string, string>) => void } = {}): string | undefined {
	const took = readQueue(slot, ws).filter((e) => e.taken?.run === run && e.kind === "intercom").flatMap((e: QueuedEvent) => ((c) => (c ? [{ c, at: Date.parse(e.taken!.at) }] : []))(slipCallOf(e)));
	const sent = (id: string) => delivered.get(run)?.has(id) === true, settled = (id: string) => sent(id) || handled.get(run)?.has(id) === true;
	for (const [i, { c, at }] of took.entries()) {
		if (settled(c.id)) continue;
		const copied = took.slice(i + 1).some(({ c: d }) => sent(d.id) && d.from.id === c.from.id && d.body === c.body);
		const why = copied ? "same-slip" : o.live?.size && !o.live.has(c.from.id) ? "sender-gone" : o.startedAt !== undefined && at < o.startedAt ? "restart" : undefined;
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
