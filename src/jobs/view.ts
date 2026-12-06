import { readRuns } from "./ledger.ts";

// The link jobs a device runs for its teammates, as the board shows them (docs/specs/2026-12-06-straw-link-later.md §1 "Visibility"): `board_read`'s section `jobs` and a line per running job in
// `/boss board`. Read from the runner's ledger; this computer's own, never shown in a remote turn.

export interface JobRow { id: string; kind: string; name: string; from: string; state: string; minutes: number }
export const jobRows = (stateDir: string, now: number): JobRow[] =>
	readRuns(stateDir).filter((r) => r.state === "queued" || r.state === "approval" || r.state === "running").sort((a, b) => a.at - b.at)
		.map((r) => ({ id: r.id.slice(0, 8), kind: r.kind, name: r.request.name, from: r.fromLabel, state: r.state, minutes: Math.max(0, Math.floor((now - (r.startedAt ?? r.at)) / 60_000)) }));
/** `job v3-unit for alice-mac: running 12 min (a1b2c3d4)`, one per running job. */
export const jobLines = (stateDir: string, now: number): string[] => jobRows(stateDir, now).filter((r) => r.state === "running").map((r) => `${r.kind} ${r.name} for ${r.from}: running ${r.minutes} min (${r.id})`);
