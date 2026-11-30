import { createHash } from "node:crypto";
import { stamp } from "../header.ts";
import { RETRY_MS } from "../train/cars.ts";
import type { Intercom } from "./carnotices.ts";

// The resend list a start makes of the saved copy (todo #189, review round 3): a restart produces a resend list, not restored trust. Each coordinator of a car held before the start (received and not ended, or forwarded to an integrator and not set
// yet) gets one notice listing its slips to send again, oldest first, with the integrator each was for; each integrator gets one notice that those cars will be resent and show as unconfirmed until then. Every field comes from the copy, which a
// process of the same user can write, so a notice is text and nothing more: it carries no forward stamp, the server stamps it as itself, and no step rests on it. The coordinator's resend and the tower's forward set everything again.

/** One car a start lists: held before it, to be sent again by its coordinator. `at`: since when it was held (the forward, or the first state). */
export interface Listed { app: string; tickets: string[]; head: string; coordinator: string; integrator: string; at: number; state: "received" | "forwarded" }
/** One notice of the list to one session. */
export interface RestartNotice { id: string; to: string; role: "coordinator" | "integrator"; count: number; text: string }

/** The most sessions of each role a start tells (a copy could name any number), and the most cars a notice lists by line. */
export const MAX_RESTART_RECIPIENTS = 64;
const MAX_LINES = 40;
/** As the car notices (carnotices.ts): tried again at 30 s, 2 min and 5 min, a session not live looked for again at a growing wait, for a day after the start. */
const KEEP_MS = 24 * 3600_000, SEND_TRIES = 1 + RETRY_MS.length, AWAY_MS = 30_000, MAX_AWAY_MS = 600_000;

const iso = (ms: number) => new Date(ms).toISOString();
const line = (n: number, l: Listed, who: string) => `${n}. ${l.app} | tickets: ${l.tickets.join(", ")} | head ${l.head.slice(0, 12)} | ${who} (${l.state} ${iso(l.at)})`;
const lines = (list: readonly Listed[], who: (l: Listed) => string) => [...list.slice(0, MAX_LINES).map((l, i) => line(i + 1, l, who(l))), ...(list.length > MAX_LINES ? [`… and ${list.length - MAX_LINES} more`] : [])].join("\n");

/** The notices of the list (see the header), the sessions of each role oldest first, and how many sessions of a role were left out over the cap. */
export function restartNotices(since: number, listed: readonly Listed[]): { notices: RestartNotice[]; capped: { role: RestartNotice["role"]; left: number }[] } {
	const sorted = [...listed].sort((a, b) => a.at - b.at || a.tickets.join(",").localeCompare(b.tickets.join(",")));
	const at = iso(since), notices: RestartNotice[] = [], capped: { role: RestartNotice["role"]; left: number }[] = [];
	const add = (role: RestartNotice["role"], of: (l: Listed) => string, head: (n: number) => string, who: (l: Listed) => string, tail = "") => {
		const groups = new Map<string, Listed[]>();
		for (const l of sorted) groups.set(of(l), [...(groups.get(of(l)) ?? []), l]);
		if (groups.size > MAX_RESTART_RECIPIENTS) capped.push({ role, left: groups.size - MAX_RESTART_RECIPIENTS });
		for (const [to, list] of [...groups].slice(0, MAX_RESTART_RECIPIENTS)) {
			const id = `car-restart-${createHash("sha256").update(`${since}/${role}/${to}`).digest("hex").slice(0, 12)}`;
			notices.push({ id, to, role, count: list.length, text: `${head(list.length)}\n${lines(list, who)}${tail}` });
		}
	};
	add("coordinator", (l) => l.coordinator, (n) => `sb restarted at ${at}; these ${n} car slips were held before it and must be resent in this order:`, (l) => `for ${l.integrator}`,
		"\nSend each to the tower again as before (call_tower why=shared). Until the tower forwards it again the server holds the car only as unconfirmed history, which authorizes nothing.");
	add("integrator", (l) => l.integrator, (n) => `sb restarted at ${at}: ${n} cars you held before the restart will be resent by their coordinators; they show as unconfirmed until then, and nothing rests on them:`, (l) => `from ${l.coordinator}`);
	return { notices, capped };
}

/** `server`: the sb server's own intercom id, which the notices are stamped from. */
export interface TellerDeps { notices: readonly RestartNotice[]; server: string; now(): number; log?(event: string, facts: Record<string, string | number | boolean>): void }

/** The sender of the list's notices, driven by the car notices' tick (carnotices.ts): the same broker, the same retries, each notice delivered once. */
export class RestartTeller {
	private readonly d: TellerDeps;
	private readonly from: number;
	private readonly state = new Map<string, { sends: number; last?: number; away?: { next: number; wait: number }; done?: boolean }>();
	constructor(deps: TellerDeps) { this.d = deps; this.from = deps.now(); }

	async tick(intercom: Intercom): Promise<void> {
		let live: Set<string> | undefined;
		for (const n of this.d.notices) {
			const s = this.state.get(n.id) ?? { sends: 0 }, now = this.d.now();
			this.state.set(n.id, s);
			if (s.done) continue;
			if (now - this.from > KEEP_MS || s.sends >= SEND_TRIES) { s.done = true; this.d.log?.("cars-restart-notice", { role: n.role, delivered: false, sends: s.sends }); continue; }
			if ((s.away && now < s.away.next) || (s.last !== undefined && now < s.last + RETRY_MS[s.sends - 1]!)) continue;
			try { live ??= new Set((await intercom.listSessions()).map((x) => x.id)); } catch { return; } // the broker cannot be asked: not the session's absence
			if (!live.has(n.to)) { const wait = s.away ? Math.min(s.away.wait * 2, MAX_AWAY_MS) : AWAY_MS; s.away = { next: now + wait, wait }; continue; }
			delete s.away;
			s.sends++;
			s.last = now;
			const message = stamp({ from: { name: "straw boss", id: this.d.server, role: "session" }, kind: "car_notice", scope: "session", to: [{ name: n.to, id: n.to, role: "session" }], reply: false }, n.text);
			try {
				const result = await intercom.send(n.to, { text: message, messageId: `${n.id}-${s.sends}` });
				s.done = result.delivered && result.delivery === "socket_delivered";
			} catch { s.done = false; }
			if (s.done) this.d.log?.("cars-restart-notice", { role: n.role, delivered: true, cars: n.count });
		}
	}
}
