import { join } from "node:path";
import type { MainCap, MainFacts } from "../capacity.ts";
import { coordinator, currentLead, type LocalNet, projectMains, wrapHeld } from "../factory.ts";
import { leadSessions } from "../lead.ts";
import { readJson } from "../netdata.ts";
import { writeJson } from "./record.ts";

const HALF_HOUR = 30 * 60_000;
type Group = "done" | "waiting" | "left open";
interface Member { id: string; name: string; group: Group; pending: boolean }
interface List { lead: string; sent?: number; members: Member[] }

/** Deferral is a fact of every open row, including those past the capacity file's display cut. */
function idleGroup(m: MainFacts | undefined, cap: MainCap | undefined, now: number): Group | undefined {
	if (!m || !cap || cap.chat || m.state !== "idle" || ["working", "blocked"].includes(m.paneStatus ?? "") || m.workers.length || m.commanding || m.background || m.heavyWaiting || cap.pause || cap.background) return;
	if (now - Math.max(m.worked ?? m.fileMtime ?? cap.updated, m.heavyEnded ?? 0) < HALF_HOUR) return;
	if (!cap.open) return "done";
	if (cap.todos?.every(t => (t.until ?? 0) > now) && (cap.open === cap.todos.length || (cap.rest ?? 0) > now)) return "waiting";
}

/** One capacity scan, no sessions polled. Exits retire their marks immediately. A failed send or a throttled entry stays pending only while it still belongs on the list. */
export async function wrapLists(dir: string, net: LocalNet, facts: MainFacts[], readings: MainCap[], now: number, tell: (id: string, text: string) => Promise<unknown>) {
	const leads = leadSessions(dir);
	if (!leads.size) return;
	const mains = projectMains(dir, net), caps = new Map(readings.map(c => [c.session, c]));
	for (const { id: lead, project } of mains) {
		if (!leads.has(lead) || currentLead(dir, project, net) !== lead) continue;
		const file = join(dir, "leads", project, "wrap-list.json"), raw = readJson(file);
		const prior = raw.lead === lead && Array.isArray(raw.members) ? raw.members as Member[] : [];
		const next: List = { lead, ...(typeof raw.sent === "number" && { sent: raw.sent }), members: [] };
		for (const m of mains) {
			if (m.project !== project || m.id === lead || wrapHeld(dir, m.id)) continue;
			const group = m.left ? "left open" : coordinator(m) && idleGroup(facts.find(f => f.session === m.id), caps.get(m.id), now);
			if (!group) continue;
			const last = prior.find(r => r?.id === m.id && r.group === group);
			next.members.push({ id: m.id, name: m.name, group, pending: last?.pending !== false });
		}
		if (next.members.some(m => m.pending) && (next.sent === undefined || now - next.sent >= HALF_HOUR)) {
			const rows = ["done", "waiting", "left open"].map(group => `${group}: ` + (next.members.filter(m => m.group === group).map(m => `${m.pending ? "+" : ""}${JSON.stringify(m.name)} (${m.id})`).join(", ") || "none"));
			const result = await tell(lead, [`Project ${project} wrap-up (+ new):`, ...rows, "Use your judgment: ask a main to wrap (boss_close_wrapped with request: true), leave it open, or give it work. Bring what remains to the boss in one list, not one question per main."].join("\n")).catch(() => undefined);
			if (result === "delivered" || result === "queued") {
				next.sent = now;
				for (const m of next.members) m.pending = false;
			}
		}
		if (JSON.stringify(raw) !== JSON.stringify(next)) writeJson(file, next);
	}
}
