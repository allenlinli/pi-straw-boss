import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { safeSession } from "./board.ts";
import type { Pane, Session } from "./herdr.ts";
import { leadOf, leadProject } from "./lead.ts";
import { fileId } from "./peertargets.ts";
import { readJson } from "./netdata.ts";
import { readRecords } from "./roles.ts";
import { writeJson } from "./server/record.ts";

export interface LocalNet { sessions: readonly Session[]; ps: readonly Pane[] }
export interface ProjectMain { id: string; name: string; project: string; duty: string; left: boolean; status: string }
export const projectOf = (cwd?: string) => {
	try { const r = cwd && leadProject(cwd); return r && r.ok ? r.project : undefined; } catch { return undefined; }
};
export const currentLead = (dir: string, project: string, { sessions, ps }: LocalNet) => {
	const lead = leadOf(dir, project, sessions, ps);
	return lead && !lead.pane.tokens?.sb_closing ? lead.session.id : undefined;
};

/** Live local mains. A role mark belongs to the session, not to a pane a new pi could have reused. */
export function projectMains(dir: string, { sessions, ps }: LocalNet): ProjectMain[] {
	const records = new Map(readRecords(dir).map(({ record }) => [fileId(record.file), record]));
	return sessions.flatMap(s => {
		const pane = ps.find(p => p.pane_id === s.herdrLocation?.paneId), tokens = pane?.tokens;
		if (!pane || tokens?.sb_role !== "main" || String(tokens.sb_opened_by ?? "").startsWith("link:") || tokens.sb_duty === "worker") return [];
		const record = records.get(s.id), left = !!(record?.handedOver || record?.wrapped);
		if (!left && tokens.sb_closing) return [];
		const project = projectOf(pane.cwd || s.cwd);
		return project ? [{ id: s.id, name: s.name || s.id, project, duty: String(tokens.sb_duty ?? "coordinator"), left, status: pane.agent_status || s.status || "unknown" }] : [];
	});
}
export function factoryReceiver(dir: string, project: string) {
	const base = join(dir, "leads", project), exit = readJson(join(base, "exit.json")), seat = readJson(join(base, "seat.json"));
	if (typeof exit.receiver === "string" && safeSession(exit.receiver) && typeof exit.at === "number" && typeof seat.at === "number" && exit.at >= seat.at) return exit.receiver;
	return undefined;
}
export const coordinator = (m: ProjectMain) => !m.left && m.duty === "coordinator";

// A refusal belongs to the main, not the lead. Keep it through a server restart or pi reload, until the next turn of work.
const holdFile = (dir: string, session: string) => join(dir, "wrap-holds", `${session}.json`);
export const wrapHeld = (dir: string, session: string) => safeSession(session) && existsSync(holdFile(dir, session));
export function holdWrap(dir: string, session: string, hold: boolean) {
	if (!safeSession(session)) return;
	if (!hold) { if (wrapHeld(dir, session)) rmSync(holdFile(dir, session), { force: true }); return; }
	mkdirSync(join(dir, "wrap-holds"), { recursive: true, mode: 0o700 });
	writeJson(holdFile(dir, session), { session });
}
