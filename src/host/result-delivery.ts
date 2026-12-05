import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runEndOf } from "./run-end.ts";

// A run's end reaches its parent once (docs/how-it-works.md#the-subagent-host). Maestro hands each `subagent_result` and `subagent_ping` to pi with a turn, as a
// steer; while the parent runs a turn, pi holds it in the agent's queue, and pi's TUI empties that queue on every abort it starts (Escape, an extension's
// `ctx.abort()`, a tree move) and on its dequeue key, putting back only typed text. The end is gone, and Maestro marked the run delivered before the send, so
// nothing sends it again (12/05: loadgate-review's result arrived while its main waited in robot_hand, whose turn_end abort emptied the queue).
//
// The host keeps each end it handed to a busy pi until pi delivers it (its `message_end`). pi settles a run it was not asked to abort only once both queues are
// drained, so an end still kept then was dropped: it goes again as Maestro sent it, and pi, idle, starts the turn that answers it. An aborted run proves
// nothing: an abort outside the TUI's handler (pi's RPC mode, a compaction, a session teardown) leaves the queue for the next run, so its ends wait for the
// next run that settles. Nothing is sent twice, and an abort is not undone by a wake.

type Send = ExtensionAPI["sendMessage"];
type Message = Parameters<Send>[0];
type Options = Parameters<Send>[1];
interface Kept { message: Message; options: Options }

const SLOT = Symbol.for("pi-straw-boss/host-result-delivery/v1");
/** The ends this process keeps, by kind and run id. A `/reload` builds the host again and its new load takes them over, as Maestro's runtime outlives it. */
export const keptEnds = (): Map<string, Kept> => ((globalThis as unknown as Record<symbol, Map<string, Kept> | undefined>)[SLOT] ??= new Map());

export interface ResultDelivery {
	/** Whether pi runs a turn now, so a send with a turn waits in its queue. */
	busy(): boolean;
	/** An end Maestro handed to a busy pi: kept until pi delivers it. Other messages, and a send without a turn, are not kept. */
	keep(message: Message, options: Options): void;
}

export function resultDelivery(pi: ExtensionAPI): ResultDelivery {
	let ctx: ExtensionContext | undefined;
	const see = (_event: unknown, c: ExtensionContext) => void (ctx = c);
	pi.on("session_start", see);
	pi.on("agent_start", see);
	pi.on("message_end", (event) => {
		const end = runEndOf(event.message as { customType?: string; details?: unknown });
		if (end) keptEnds().delete(`${end.kind}:${end.id}`);
	});
	pi.on("agent_settled", (event) => {
		if (event.aborted) return;
		const kept = keptEnds();
		// pi defers a send with a turn made while it settles, and starts that turn once every handler has run. One that throws stays kept for the next settle.
		for (const [key, { message, options }] of [...kept]) {
			pi.sendMessage(message, options);
			kept.delete(key);
		}
	});
	return {
		busy() {
			try {
				return ctx?.isIdle() === false;
			} catch {
				return false; // a context pi retired with its session tells nothing: keep nothing rather than risk a second send
			}
		},
		keep(message, options) {
			const end = runEndOf(message);
			if (end && options?.triggerTurn !== false && options?.deliverAs !== "nextTurn") keptEnds().set(`${end.kind}:${end.id}`, { message, options });
		},
	};
}
