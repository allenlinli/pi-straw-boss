import type { MainFacts } from "../capacity.ts";
import { heavyWaits, QUEUE_WARM_MS, waitNotice } from "../heavy/waits.ts";
import { line } from "../safetext.ts";
import type { CapDeps } from "./capwatch.ts";

// In the watch's existing _sent.json: the last warm wake (initially the queue entry) and the first look after release. A restart neither repeats a wake nor ages a queued command into a stall.
const WARM = "heavy-warm:", END = "heavy-end:";
export const heavyMark = (key: string) => key.startsWith(WARM) || key.startsWith(END);
export async function heavyMainFacts(d: CapDeps, mains: MainFacts[], sent: Record<string, number>, now: number): Promise<MainFacts[]> {
	if (!d.stateDir) return mains;
	const waits = heavyWaits(d.stateDir, now), keep = new Set<string>(), facts: MainFacts[] = [];
	for (const m of mains) {
		const w = m.role === "main" ? waits.get(m.session) : undefined, warm = WARM + m.session, end = END + m.session;
		if (w) {
			keep.add(warm);
			const last = sent[warm] ??= w.queuedAt;
			if (now - last >= QUEUE_WARM_MS) {
				const text = waitNotice(line(m.name.slice(0, 80)), w, now);
				if (await d.tell({ kind: "heavy-wait", key: m.session, text, mainText: text, main: m.session, mainOnly: true }).catch(() => false)) sent[warm] = now;
			}
			facts.push({ ...m, heavyWaiting: true });
		} else {
			if (sent[warm] !== undefined) sent[end] = now;
			keep.add(end);
			facts.push(sent[end] !== undefined ? { ...m, heavyEnded: sent[end] } : m);
		}
	}
	for (const key of Object.keys(sent)) if (heavyMark(key) && !keep.has(key)) delete sent[key];
	return facts;
}
