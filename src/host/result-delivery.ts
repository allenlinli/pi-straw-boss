import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runEndOf } from "./run-end.ts";

// A run's end reaches its parent once (docs/how-it-works.md#the-subagent-host). Maestro hands each `subagent_result` and `subagent_ping` to pi with a turn, as a
// steer; while the parent runs a turn, pi holds it in the agent's queue, and pi's TUI empties that queue on every abort it starts (Escape, an extension's
// `ctx.abort()`, a tree move) and on its dequeue key, putting back only typed text. The end is gone, and Maestro marked the run delivered before the send, so
// nothing sends it again (12/05: loadgate-review's result arrived while its main waited in robot_hand, whose turn_end abort emptied the queue).
// sb's own steers ride the same queue and are marked sent as they go (`steerKept`): those whose loss leaves a coordinator without a result or a required action.
//
// The host keeps each end it handed to a busy pi until pi delivers it (its `message_end`). pi settles a run it was not asked to abort only once both queues are
// drained, so an end still kept then was dropped: it goes again as Maestro sent it, and pi, idle, starts the turn that answers it. An aborted run proves
// nothing: an abort outside the TUI's handler (pi's RPC mode, a compaction, a session teardown) leaves the queue for the next run, so its ends wait for the
// next run that settles. Nothing is sent twice, and an abort is not undone by a wake.
//
// A kept message belongs to the session pi had when it was sent (review R-F002). The store outlives a session switch in the same process, so at each session start
// it goes on only into that session (a `/reload`) or its rotation successor, the session boss_rotate starts with pi's `newSession` naming the old file as its parent;
// a `/resume`, a fork or a plain `/new` drops it, with one log line.

type Send = ExtensionAPI["sendMessage"];
type Message = Parameters<Send>[0];
type Options = Parameters<Send>[1];
interface Kept { message: Message; options: Options; /** The session id and file it was sent into: unknown for one an older load kept. */ session?: string; file?: string }

const SLOT = Symbol.for("pi-straw-boss/host-result-delivery/v1");
/** The messages this process keeps, by `keyOf`. A `/reload` builds the host again and its new load takes them over, as Maestro's runtime outlives it. */
export const keptEnds = (): Map<string, Kept> => ((globalThis as unknown as Record<symbol, Map<string, Kept> | undefined>)[SLOT] ??= new Map());

/** What names a kept message: a run end by its kind and run id; any other by its type, content and details, which pi hands to `message_end` as they were sent. */
const keyOf = (m: { customType?: string; content?: unknown; details?: unknown }): string => {
	const end = runEndOf(m);
	return end ? `${end.kind}:${end.id}` : `${m.customType}\n${JSON.stringify([m.content ?? null, m.details ?? null])}`;
};
/** The session a context stands for; none for a context pi retired with its session. */
function sessionOf(c: ExtensionContext | undefined): { id: string; file?: string; parent?: string } | undefined {
	if (!c) return undefined;
	try {
		const sm = c.sessionManager;
		return { id: sm.getSessionId(), file: sm.getSessionFile(), parent: sm.getHeader()?.parentSession };
	} catch {
		return undefined;
	}
}
const mine = (kept: Kept, id: string | undefined): boolean => kept.session === undefined || kept.session === id;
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

/** The delivery each API registered with, for `steerKept`. */
const installed = new WeakMap<object, ResultDelivery>();
/** Sends one of sb's own steers through the delivery of its API, which keeps it until pi delivers it; an API with none (a test of one module) sends it plainly. */
export function steerKept(pi: Pick<ExtensionAPI, "sendMessage">, message: Message, options?: Options): void {
	const delivery = installed.get(pi);
	if (delivery) delivery.send(message, options);
	else pi.sendMessage(message, options);
}

export function resultDelivery(pi: ExtensionAPI): ResultDelivery {
	let ctx: ExtensionContext | undefined;
	pi.on("session_start", (event, c) => {
		ctx = c;
		const here = sessionOf(c);
		if (!here) return;
		let gone = 0;
		for (const [key, kept] of keptEnds()) {
			if (mine(kept, here.id)) continue;
			if (event.reason === "new" && here.parent && kept.file === here.parent) Object.assign(kept, { session: here.id, file: here.file });
			else (keptEnds().delete(key), gone++);
		}
		dropped(gone, `another session's (${event.reason})`);
	});
	pi.on("agent_start", (_event, c) => void (ctx = c));
	pi.on("message_end", (event) => {
		const m = event.message as { role?: string; customType?: string; content?: unknown; details?: unknown };
		if (m.role === "custom" && keptEnds().size) keptEnds().delete(keyOf(m));
	});
	pi.on("agent_settled", (event, c) => {
		if (event.aborted) return;
		const kept = keptEnds(), id = sessionOf(c)?.id;
		// pi defers a send with a turn made while it settles, and starts that turn once every handler has run. One that throws stays kept for the next settle.
		for (const [key, entry] of [...kept]) {
			if (!mine(entry, id)) continue;
			pi.sendMessage(entry.message, entry.options);
			kept.delete(key);
		}
	});
	const hold = (message: Message, options: Options) => {
		const here = sessionOf(ctx);
		keptEnds().set(keyOf(message), { message, options, ...(here ? { session: here.id, ...(here.file ? { file: here.file } : {}) } : {}) });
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
