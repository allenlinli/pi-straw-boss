import { constants, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { verifiedSession } from "./eventsession.ts";
import type { Slot } from "./record.ts";
import { references } from "./towerhistory.ts";
import type { RunRecord } from "./towerrunstore.ts";

export interface SessionCheck {
	/** Live pane paths and broker session ids. An unavailable listing must reject, never mean empty. */
	live(): Promise<string[]>;
	alive(pid: number): boolean;
	/** A server that handed its slot over while the listing was in flight cannot unlink anything. */
	retired?(): boolean;
}

// A queued boss message need not set bossIn (e.g. a wait-card press). A direct user message can also outlive a lost
// run-boss report. Require a real, acknowledged tower event and refuse incomplete, unfamiliar or human turns.
async function automatic(slot: Slot, file: string, r: RunRecord) {
	const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const checked = verifiedSession(slot, r.workspace, r, handle.fd);
		if (!checked || checked.size > 8 * 1024 * 1024) return false;
		const text = await handle.readFile("utf8");
		if (!text.endsWith("\n") || verifiedSession(slot, r.workspace, r, handle.fd)?.seal !== checked.seal) return false;
		let event = false, assistant = false;
		for (const line of text.slice(0, -1).split("\n").slice(1)) {
			const row = JSON.parse(line);
			if (row.type === "message") {
				if (row.message?.role === "assistant") assistant = true;
				else if (row.message?.role !== "toolResult" && row.message?.role !== "system") return false;
			} else if (row.type === "custom_message") {
				if (row.customType !== "straw-tower") return false;
				if (row.details?.kind === undefined && (row.details?.brief === true || row.details?.steer === true)) continue;
				if (!["intercom", "timer", "notice"].includes(row.details?.kind) || !r.events.includes(row.details?.id)) return false;
				event = true;
			} else if (!["custom", "session_info", "model_change", "thinking_level_change", "compaction", "usage"].includes(row.type)) return false;
		}
		return event && assistant;
	} finally { await handle.close(); }
}

function sameFile(path: string, file: string) {
	if (!isAbsolute(path)) return false;
	if (resolve(path) === file) return true;
	try { return realpathSync(path) === file; }
	catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; return false; }
}

/** Called only for records actually removed by the rolling limit. A failed check leaves an orphan, never a pending delete. */
export async function expireSessions(slot: Slot, workspace: string, dropped: RunRecord[], check: SessionCheck, commit: (unlink: () => void) => void) {
	const candidates = dropped.filter(r => r.eventSession?.seal && r.outcome === "done" && r.endedAt && Date.parse(r.endedAt) >= Date.parse(r.startedAt) && r.bossIn === undefined && r.left === undefined && r.pid);
	if (!candidates.length) return;
	const kept = await references(slot);
	for (const r of candidates) {
		const found = verifiedSession(slot, workspace, r);
		if (!found || !await automatic(slot, found.file, r)) continue;
		const file = found.file, id = r.eventSession!.id;
		if (dropped.some(other => other !== r && other.file && sameFile(other.file, file))) continue;
		if ([...kept].some(path => sameFile(path, file))) continue;
		if (check.retired?.()) return;
		const live = await check.live();
		if (check.retired?.()) return;
		if (live.some(path => path === id || sameFile(path, file)) || check.alive(r.pid!)) continue;
		commit(() => {
			if (readdirSync(dirname(file)).filter(name => name.toLowerCase().endsWith(".jsonl")).length !== 1) return;
			if (verifiedSession(slot, workspace, r)?.seal !== found.seal) return;
			unlinkSync(file);
			try { rmdirSync(dirname(file)); } catch { /* leave every other entry alone */ }
		});
	}
}
