import { type Ctx, probe, type Probe } from "./client.ts";
import { loadFactor, systemLoadPerCore } from "./load.ts";
import type { ServerRecord } from "./record.ts";
import { callControl, ControlError } from "./socket.ts";

// A server that runs and answers its hello late is waited for, not taken as gone (docs/how-it-works.md, A slow sb server). On 2026-11-29 and 11-30 (load 4 to 5.5 per core) a session's look gave up
// on the hello after 2 s and failed the request before sending it: a tower run's polls, its tool calls and its tower_done all failed so ("runs but did not answer hello", 13 run transcripts), and the
// server, which heard no poll for 30 s, ended 19 runs as crashed. A look now gives the hello a window stretched by the load and asks again while nothing was sent.

/** The look's probe of the hello, the hello of the request's own connection, and how long a look asks again for a hello that comes late (never past the request's own timeout or deadline). */
export const PROBE_MS = 2000, HELLO_MS = 5000, PATIENCE_MS = 30_000;
const FIRST_GAP = 250, MAX_GAP = 2000;

/** The windows and the load a look uses (tests set them). */
export interface Patience { load?: () => number; probeMs?: number; helloMs?: number; patienceMs?: number }
type Answer = { ok: boolean; error?: string; [key: string]: unknown };

/**
 * The probe and the send of one request of a look (server-look.ts `ask`). Each is asked again, after a gap that grows from 250 ms to 2 s, while the server's hello comes late (a probe that timed out
 * on a server that runs; a request whose hello timed out before it was written), until `patienceMs` has passed, the request's own timeout or its deadline. A failure after the request was written is
 * never asked again: it may have been carried out. A claim's failure before it was written tells the run it may claim again (runmode.ts `claimRun`).
 */
export function patience(ctx: Ctx, request: Record<string, unknown>, o: { timeoutMs: number; deadline?: number } & Patience) {
	const factor = loadFactor((o.load ?? systemLoadPerCore)()), until = Math.min(o.deadline ?? Infinity, ctx.now() + Math.min(o.timeoutMs, o.patienceMs ?? PATIENCE_MS));
	const probeMs = Math.round((o.probeMs ?? PROBE_MS) * factor), helloMs = Math.round((o.helloMs ?? HELLO_MS) * factor);
	const again = async <T>(attempt: () => Promise<T>, late: (got: T) => boolean): Promise<T> => {
		for (let gap = FIRST_GAP; ; gap = Math.min(gap * 2, MAX_GAP)) {
			const got = await attempt();
			if (!late(got) || ctx.now() + gap >= until) return got;
			await ctx.sleep(gap);
		}
	};
	const retryHello = request.cmd === "claim" ? { retryHello: true } : {};
	return {
		retryHello,
		probe: (): Promise<Probe> => again(() => probe(ctx, o.deadline, false, probeMs), (seen) => seen.slow === true && !seen.live),
		async send(record: ServerRecord): Promise<Answer> {
			const sent = await again(async (): Promise<{ answer: Answer; late?: true }> => {
				const ms = o.deadline === undefined ? o.timeoutMs : Math.max(1, Math.min(o.timeoutMs, o.deadline - ctx.now()));
				try {
					return { answer: (await callControl(record.socket, record.secret, { ...request, cmd: String(request.cmd) }, ms, helloMs)).reply ?? { ok: false, error: "the sb server gave no answer" } };
				} catch (error) {
					const late = error instanceof ControlError && error.failure === "timeout" && !error.sent;
					return { answer: { ok: false, error: (error as Error).message, ...(late ? retryHello : {}) }, ...(late ? { late: true as const } : {}) };
				}
			}, (got) => got.late === true);
			return sent.answer;
		},
	};
}
