import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runEndOf } from "./run-end.ts";
import { controlsHost, transferredRun, type HostReceipt } from './rotation.ts';

// A run's end reaches its parent once (docs/how-it-works.md#the-subagent-host). Maestro hands each `subagent_result` and `subagent_ping` to pi with a turn, as a
// steer; while the parent runs a turn, pi holds it in the agent's queue, and pi's TUI empties that queue on every abort it starts (Escape, an extension's
// `ctx.abort()`, a tree move) and on its dequeue key, putting back only typed text. The end is gone, and Maestro marked the run delivered before the send, so
// nothing sends it again (12/05: loadgate-review's result arrived while its main waited in robot_hand, whose turn_end abort emptied the queue).
// sb's own steers ride the same queue and are marked sent as they go (`steerKept`): those whose loss leaves a coordinator without a result or a required action.
//
// The host keeps each end it handed to a busy pi until pi delivers it (its `message_end`). pi settles a run it was not asked to abort only once both queues are
// drained, so an end still kept then was dropped: it goes again as Maestro sent it, and pi, idle, starts the turn that answers it.
//
// An aborted run starts no turn: the boss's Escape and robot_hand's hold stand (review R-F001). Whether the queue went with the abort, pi does not tell an
// extension. In pi's TUI every abort it starts empties the queue (Escape, an extension's `ctx.abort()`, a tree move); the aborts that leave it are a compaction's
// (`/compact`, `ctx.compact()`) and a session teardown's, which kills the queue with its session. So in the TUI, `QUIET_MS` after an aborted settle, a kept message
// of this session goes into the transcript without a turn (pi stores it at once, idle), unless pi is busy then or a run, a compaction or a teardown began since:
// those leave it kept, for the queue's own delivery or the next clean settle. A message kept while the run was already aborting (the TUI empties the queue and
// then aborts, and the run winds down after) came after the emptying and is still queued: it waits for the next run too (review RV-F001). Elsewhere (pi's RPC
// mode) an abort leaves the queue for the next run, and a message dropped by an abort goes again when the next run settles without one. One case sends a
// message twice: a compaction whose work starts later than `QUIET_MS` after the settle, which happens only when an extension's `agent_settled` handler, or a
// send pi defers to the settle's end, holds pi that long.
//
// The store is bounded for a process whose every settle is aborted (review R-F003): a message older than `KEEP_MS` is stale and dropped rather than sent, and past
// `MAX_KEPT` the oldest go; each pass that drops any logs one line.
//
// A kept message belongs to the session pi had when it was sent (review R-F002). The store outlives a session switch in the same process, so at each session start
// it goes on only into that session (a `/reload`) or a successor explicitly activated by the rotation controller. A parent header is not a receipt.

type Send = ExtensionAPI["sendMessage"];
type Message = Parameters<Send>[0];
type Options = Parameters<Send>[1];
interface Kept { message: Message; options: Options; transferred?: true; /** The session id and file it was sent into: unknown for one an older load kept. */ session?: string; file?: string; /** When it was kept; an older load kept none, and its first sighting stands in. */ at?: number; /** Kept while the run was aborting, after the TUI emptied the queue: still queued, never stored by `quiet`; the next run clears it. */ aborting?: boolean }

const SLOT = Symbol.for("pi-straw-boss/host-result-delivery/v1");
/** The messages this process keeps, by `keyOf`. A `/reload` builds the host again and its new load takes them over, as Maestro's runtime outlives it. */
export const keptEnds = (): Map<string, Kept> => ((globalThis as unknown as Record<symbol, Map<string, Kept> | undefined>)[SLOT] ??= new Map());

/** What names a kept message: a run end by its kind and run id; any other by its type, content and details, which pi hands to `message_end` as they were sent. */
const keyOf = (m: { customType?: string; content?: unknown; details?: unknown }): string => {
	const end = runEndOf(m);
	return end ? `${end.kind}:${end.id}` : `${m.customType}\n${JSON.stringify([m.content ?? null, m.details ?? null])}`;
};
/** The session a context stands for; none for a context pi retired with its session. */
function sessionOf(c: ExtensionContext | undefined): { id: string; file?: string } | undefined {
	if (!c) return undefined;
	try {
		const sm = c.sessionManager;
		return { id: sm.getSessionId(), file: sm.getSessionFile() };
	} catch {
		return undefined;
	}
}
const mine = (kept: Kept, here: ReturnType<typeof sessionOf>): boolean => kept.session === undefined || (kept.session === here?.id && kept.file === here?.file);
export function moveKept(from: HostReceipt['from'], to: HostReceipt['to']): void {
	for (const kept of keptEnds().values()) {
		if (kept.session !== from.id || kept.file !== from.file) continue;
		Object.assign(kept, { session: to.id, file: to.file, transferred: true });
		delete kept.aborting;
	}
}
/** One log line for messages the store let go, which nothing will deliver. */
function dropped(count: number, why: string): void {
	if (count) console.warn(`[pi-straw-boss] dropped ${count} kept subagent message${count === 1 ? "" : "s"}: ${why}`);
}
/** Whether pi holds a send in its queue while it runs a turn: one with a turn, not stored for the next turn. */
const queues = (options: Options): boolean => options?.triggerTurn !== false && options?.deliverAs !== "nextTurn";

export interface ResultDelivery {
	/** Whether pi runs a turn now, so a send with a turn waits in its queue. */
	busy(): boolean;
	/** An end Maestro handed to a busy pi: kept until pi delivers it. Other messages, and a send without a turn, are not kept. */
	keep(message: Message, options: Options): void;
	/** One of sb's own messages: sent, and kept as an end is when pi queues it. */
	send(message: Message, options?: Options): void;
}

/** How long after an aborted settle the TUI's kept messages go into the transcript: pi starts a compaction's work only once every settle handler has run. */
export const QUIET_MS = 3000;
/** How long a kept message stays, and how many the store holds. */
export const KEEP_MS = 24 * 3_600_000, MAX_KEPT = 50;
/** The events after which an aborted settle's kept messages stay kept: a run, a compaction (its queue intact), a session start or teardown. */
const MOVES = ["agent_start", "session_start", "session_shutdown", "session_before_compact", "session_compact", "session_compact_failed"] as const;

/** The delivery each API registered with, for `steerKept`. */
const installed = new WeakMap<object, ResultDelivery>();
/** Sends one of sb's own steers through the delivery of its API, which keeps it until pi delivers it; an API with none (a test of one module) sends it plainly. */
export function steerKept(pi: Pick<ExtensionAPI, "sendMessage">, message: Message, options?: Options): void {
	const delivery = installed.get(pi);
	if (delivery) delivery.send(message, options);
	else pi.sendMessage(message, options);
}

export interface DeliveryDeps {
	/** Runs `fn` once `QUIET_MS` passed; a test runs it itself. */
	later?(fn: () => void): void;
	/** The clock the age cap reads. */
	now?(): number;
}

export function resultDelivery(pi: ExtensionAPI, deps: DeliveryDeps = {}): ResultDelivery {
	const later = deps.later ?? ((fn: () => void) => void setTimeout(fn, QUIET_MS).unref()), now = deps.now ?? Date.now;
	/** Drops what is too old, then the oldest past the count, with one line for each. */
	const prune = () => {
		if (!controlsHost(undefined, pi)) return;
		const kept = keptEnds(), t = now();
		let old = 0;
		for (const [key, entry] of kept) {
			if (entry.transferred) continue;
			entry.at ??= t;
			if (t - entry.at > KEEP_MS) (kept.delete(key), old++);
		}
		dropped(old, `kept over ${KEEP_MS / 3_600_000} h`);
		const ordinary = [...kept].filter(([,entry]) => !entry.transferred);
		const over = ordinary.sort(([, x], [, y]) => x.at! - y.at!).slice(0, Math.max(0, ordinary.length - MAX_KEPT));
		for (const [key] of over) kept.delete(key);
		dropped(over.length, `more than ${MAX_KEPT} kept`);
	};
	let ctx: ExtensionContext | undefined, moves = 0;
	for (const name of MOVES) pi.on(name as "agent_start", () => void moves++);
	pi.on("session_start", (_event, c) => {
		ctx = c;
		if (controlsHost(c.sessionManager, pi)) prune();
	});
	pi.on("agent_start", (_event, c) => {
		ctx = c;
		if (!controlsHost(c.sessionManager, pi)) return;
		const here = sessionOf(c);
		for (const entry of keptEnds().values()) if (mine(entry, here)) delete entry.aborting; // this run delivers the queue it was left, or a TUI abort empties it
	});
	pi.on("message_end", (event, c) => {
		const m = event.message as { role?: string; customType?: string; content?: unknown; details?: unknown };
		if (m.role !== 'custom' || !keptEnds().size) return;
		const key = keyOf(m), entry = keptEnds().get(key);
		if (entry && mine(entry, sessionOf(c))) keptEnds().delete(key);
	});
	/** The TUI's aborted settle, `QUIET_MS` on: this session's kept messages go into the transcript, with no turn, if nothing moved and pi is idle. */
	const quiet = (at: number, c: ExtensionContext) => {
		let here: ReturnType<typeof sessionOf>;
		try {
			if (at !== moves || !c.isIdle() || !controlsHost(c.sessionManager, pi)) return;
			here = sessionOf(c);
		} catch {
			return; // a context retired with its session: the next session start decides
		}
		if (!here) return;
		const kept = keptEnds();
		for (const [key, entry] of [...kept]) {
			if (!mine(entry, here) || entry.aborting) continue;
			pi.sendMessage(entry.message, { triggerTurn: false }); // pi, idle, stores it at once and reports it to no extension
			kept.delete(key);
		}
	};
	pi.on("agent_settled", (event, c) => {
		if (!controlsHost(c.sessionManager, pi)) return;
		if (event.aborted) {
			const at = ++moves;
			if (c.mode === "tui" && keptEnds().size) later(() => quiet(at, c));
			return;
		}
		prune();
		const kept = keptEnds(), here = sessionOf(c);
		// pi defers a send with a turn made while it settles, and starts that turn once every handler has run. One that throws stays kept for the next settle.
		for (const [key, entry] of [...kept]) {
			if (!mine(entry, here)) continue;
			pi.sendMessage(entry.message, entry.options);
			if (!entry.transferred) kept.delete(key); // transferred messages wait for message_end, even after a replay
		}
	});
	const hold = (message: Message, options: Options) => {
		const here = sessionOf(ctx), key = keyOf(message), kept = keptEnds(), end = runEndOf(message);
		let aborting = false;
		try {
			aborting = ctx?.signal?.aborted === true; // the run's own signal, live: aborted once the TUI emptied the queue and aborted
		} catch { /* a context retired with its session */ }
		kept.delete(key); // a message sent again is as new as its last send
		kept.set(key, { message, options, at: now(), ...(end && transferredRun(end.id) ? {transferred:true} : {}), ...(aborting ? { aborting } : {}), ...(here ? { session: here.id, ...(here.file ? { file: here.file } : {}) } : {}) });
		prune();
	};
	const delivery: ResultDelivery = {
		busy() {
			try {
				return ctx?.isIdle() === false;
			} catch {
				return false; // a context pi retired with its session tells nothing: keep nothing rather than risk a second send
			}
		},
		keep(message, options) {
			if (runEndOf(message) && queues(options)) hold(message, options);
		},
		send(message, options) {
			const queued = delivery.busy();
			pi.sendMessage(message, options);
			// After the send: a send that threw is its sender's to retry, not ours to keep.
			if (queued && queues(options)) hold(message, options);
		},
	};
	installed.set(pi, delivery);
	return delivery;
}
