import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Channel, Kit, State } from "./state.ts";

const words = {
	server: ["server slow", "the sb server answers again"],
	list: ["session list slow", "the session list answers again"],
	intercom: ["intercom down", "intercom is connected again"],
	herdr: ["Herdr unavailable", "Herdr lists workspaces again"],
} as const;
type Problem = keyof typeof words;
interface Episode { count: number; since: number; pid?: number; pidSince: number; remedyShown: boolean; loud: boolean }
/** A relapse this soon after a recovery is the same flapping problem: it stays in the footer until it lasts `LOUD_AFTER_MS`. */
const QUIET_RELAPSE_MS = 600_000, LOUD_AFTER_MS = 180_000;
const clock = (ms: number) => { const t = new Date(ms); return [t.getHours(), t.getMinutes()].map(n => String(n).padStart(2, "0")).join(":"); };

/** Background observations only. No repeat timer: the next failed check supplies a current remedy, never a saved kill command. */
export function paneWarnings(ui: Pick<ExtensionContext["ui"], "notify" | "setStatus">, now: () => number) {
	const open = new Map<Problem, Episode>(), quietUntil = new Map<Problem, number>();
	let closed = false;
	const render = () => ui.setStatus("sb-transport", open.size ? "sb: " + [...open].map(([key, e]) => `${words[key][0]} ×${e.count} since ${clock(e.since)}`).join(" · ") : undefined);
	const fail = (key: Problem, short: string, remedy?: string, pid?: number) => {
		if (closed) return true;
		const at = now(), e = open.get(key) ?? { count: 0, since: at, pid, pidSince: at, remedyShown: false, loud: at >= (quietUntil.get(key) ?? 0) };
		open.set(key, e);
		if (e.count++ === 0 ? e.loud : !e.loud && at - e.since >= LOUD_AFTER_MS && (e.loud = true)) ui.notify(`Straw Boss: ${short}`, "warning");
		if (e.pid !== pid) { e.pid = pid; e.pidSince = at; }
		if (remedy && !e.remedyShown && at - e.pidSince >= 180_000) {
			e.remedyShown = true;
			ui.notify(`Straw Boss: ${remedy}`, "warning");
		}
		render(); return true;
	};
	const recovered = (key: Problem, text: string = words[key][1]) => {
		const e = open.get(key);
		if (!e) return;
		open.delete(key); quietUntil.set(key, now() + QUIET_RELAPSE_MS);
		if (e.loud) ui.notify(`Straw Boss: ${text}`, "info");
		render();
	};
	// pi-intercom's extension channel and the sb control reply carry these as plain messages, not typed errors. Match the transport's own words only.
	const background = (error: unknown) => {
		const msg = error instanceof Error ? error.message : String(error);
		if (msg === "List sessions timeout") return fail("list", "the session list is slow to answer.");
		if (/^(?:(?:pi-)?Intercom is not connected|Not connected|Client disconnected)$/i.test(msg)) return fail("intercom", "intercom is not connected.");
		if (/^herdr workspace\.list failed: (timeout|closed|socket_error)\b/.test(msg)) return fail("herdr", "Herdr did not answer the workspace list.");
		const held = /^the sb server \(pid (\d+)\) of pi-straw-boss \S+ (runs but did not answer hello;|did not answer this package's control handshake,)/.exec(msg);
		return held ? server(Number(held[1]), msg, held[2]!.startsWith("did not")) : false;
	};
	const server = (pid: number, remedy: string, unread: boolean) => fail("server", unread ? `the sb server has not answered (recorded pid ${pid}); retrying quietly.` : `the sb server is slow to answer (pid ${pid}); retrying quietly.`, remedy, pid);
	return { background, server, recovered, close() { closed = true; if (open.size) { open.clear(); render(); } } };
}

export function registerPaneWarnings({ pi, s, cfg }: Kit) {
	pi.on("session_start", (_event, ctx) => { s.warnings?.close(); s.warnings = ctx.hasUI ? paneWarnings(ctx.ui, cfg.now) : undefined; });
	pi.on("session_shutdown", () => { s.warnings?.close(); s.warnings = undefined; });
}

/** B7: the waits before each retry of a session list that failed on one of `LIST_TRANSIENT`. */
export const LIST_RETRY_MS = [500, 1500, 3000] as const;
/** pi-intercom's channel throws these while it reconnects and after its fixed 5 s list timeout: a later read may pass. */
const LIST_TRANSIENT = new Set(["List sessions timeout", "Intercom is not connected"]);
/**
 * One read of the session list, tried again at `LIST_RETRY_MS` on exactly the transient errors (B7). reach.ts reads through it where a call_tower finds and posts to its tower (`live`, `read`); the channel itself stays as pi-intercom
 * gives it, so the election's and presence's reads keep their timing.
 */
export const listRetrying = <T>(channel: { listSessions(): Promise<T> }, sleep: (ms: number) => Promise<void>, i = 0): Promise<T> =>
	channel.listSessions().catch((error: unknown) => (i < LIST_RETRY_MS.length && LIST_TRANSIENT.has((error as Error)?.message) ? sleep(LIST_RETRY_MS[i]!).then(() => listRetrying(channel, sleep, i + 1)) : Promise.reject(error)));

/** The periodic presence refresh also reads this list, even if no more channel events arrive. A failed read proves no recovery. */
export async function sessionList(s: State, channel: Channel) {
	const warnings = s.warnings, sessions = await channel.listSessions();
	warnings?.recovered("list"); warnings?.recovered("intercom");
	return sessions;
}
