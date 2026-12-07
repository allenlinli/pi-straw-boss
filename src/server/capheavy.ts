import type { MainFacts } from "../capacity.ts";
import { heavyWaits, QUEUE_WARM_MS, waitNotice } from "../heavy/waits.ts";
import { line } from "../safetext.ts";
import type { CapDeps } from "./capwatch.ts";

// The last ticket's queuedAt, last delivered wake and first look outside the queue, in _sent.json. Silence can mean a missed heartbeat or a missing main, not a new ticket.
const TICKET = "heavy-ticket:", WARM = "heavy-warm:", END = "heavy-end:", GONE_MS = 24 * 3600_000;
export const heavyMark = (key: string) => key.startsWith(TICKET) || key.startsWith(WARM) || key.startsWith(END);
export async function heavyMainFacts(d: CapDeps, mains: MainFacts[], sent: Record<string, number>, now: number): Promise<MainFacts[]> {
	if (!d.stateDir) return mains;
	const waits = heavyWaits(d.stateDir, now), live = new Map(mains.filter(m => m.role === "main").map(m => [m.session, m]));
	// Follow known waits even while the broker omits their main, so the release floor is the look that saw the ticket leave, not the main's return.
	const sessions = new Set([...live.keys(), ...Object.keys(sent).filter(k => k.startsWith(WARM)).map(k => k.slice(WARM.length))]);
	for (const session of sessions) {
		const m = live.get(session), w = waits.get(session), ticket = TICKET + session, warm = WARM + session, end = END + session;
		if (w) {
			delete sent[end];
			const last = sent[warm] = sent[ticket] === undefined || sent[ticket] === w.queuedAt ? Math.max(sent[warm] ?? w.queuedAt, w.queuedAt) : w.queuedAt;
			sent[ticket] = w.queuedAt;
			if (m && m.paneStatus !== "working" && now - last >= QUEUE_WARM_MS) {
				const text = waitNotice(line(m.name.slice(0, 80)), w, now);
				if (await d.tell({ kind: "heavy-wait", key: session, text, mainText: text, main: session, mainOnly: true }).catch(() => false)) sent[warm] = now;
			}
		} else if (sent[warm] !== undefined) sent[end] ??= now;
		if (!m && sent[end] !== undefined && now - sent[end] >= GONE_MS) { delete sent[ticket]; delete sent[warm]; delete sent[end]; }
	}
	// An older watch could have persisted only the end mark. Let those expire too.
	for (const key of Object.keys(sent)) if (key.startsWith(END) && !sessions.has(key.slice(END.length)) && now - sent[key]! >= GONE_MS) delete sent[key];
	return mains.map(m => m.role !== "main" ? m : waits.has(m.session) ? { ...m, heavyWaiting: true } : sent[END + m.session] !== undefined ? { ...m, heavyEnded: sent[END + m.session] } : m);
}
