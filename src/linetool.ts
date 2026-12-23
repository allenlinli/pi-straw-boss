import { askYield, cap, changed, drop, order, pause, remove, resume, suggest, width } from "./lineops.ts";
import type { Line, Table } from "./lines.ts";
import { parseAfter, parseSpan } from "./linetext.ts";

// `tower_line` (docs/specs/2026-12-23-baton.md, The tower): what a tower changes in a resource line. The turns pass by themselves, so in the normal case it calls nothing. A pi tower and a tower run of the sb server share this body
// (tools.ts, server/runtools.ts); a project lead has `cli.mjs turn order` for its own project's entries (server/joincli.ts).

export const TOWER_LINE_DESCRIPTION =
	"Change a resource line: who uses a shared machine or database next (board_read only lines shows them). Turns pass by themselves, so call it for an exception only. " +
	"order: entry goes directly before another. pause/resume: no next turn starts; the running one goes on. yield: ask the holder to stop at a safe point. suggest: propose one run for several entries, the first carrying it. " +
	"yield and suggest only ask. drop: take an entry off; never a running command. remove: an empty line.";
export const OPS = ["order", "pause", "resume", "width", "cap", "yield", "suggest", "drop", "remove"] as const;
export interface TowerLineArgs { line: string; op: string; entry?: string; before?: string; entries?: string[]; why?: string; until?: string; width?: number; cap?: string }
export interface TowerLineEnv { open(line: string): Line; /** Every line there is: a tower names one, it makes none. */ names(): string[]; now(): number; /** The tower's workspace: whose tower is asked again about a pause without an end. */ workspace: string }
const DAY_MS = 24 * 3600_000;

export async function towerLine(env: TowerLineEnv, args: TowerLineArgs): Promise<{ text: string; details: { line: string; op: string } }> {
	const line = String(args.line ?? ""), op = args.op as (typeof OPS)[number], now = env.now();
	if (!OPS.includes(op)) throw new Error(`op: ${OPS.join(", ")}`);
	if (!env.names().includes(line)) throw new Error(`No line ${JSON.stringify(line).slice(0, 40)}. The lines: ${env.names().join(", ") || "none yet; the first turn makes one"}`);
	const need = (name: "entry" | "before" | "why") => { const v = typeof args[name] === "string" ? args[name].replace(/\s+/g, " ").trim() : ""; if (!v) throw new Error(`${op} needs ${name}`); return v.slice(0, 300); };
	const work = ((): ((t: Table) => string) => {
		switch (op) {
			case "order": { const entry = need("entry"), before = need("before"); return (t) => order(t, line, entry, before, now); }
			case "pause": {
				const why = need("why"), span = args.until === undefined ? undefined : parseSpan(args.until), at = args.until === undefined ? undefined : span !== undefined ? now + span : ((a) => (a && "at" in a ? a.at : undefined))(parseAfter(args.until, now));
				if (args.until !== undefined && (at === undefined || at <= now || at - now > 7 * DAY_MS)) throw new Error(`until ${args.until} is no time ahead, such as 45m, 08:00 or 2026-12-24T08:00; leave it out when something else ends the pause, and name that in why`);
				return (t) => pause(t, line, { why, at: now, by: env.workspace, ...(at !== undefined ? { until: at } : {}) });
			}
			case "resume": return (t) => resume(t, line);
			case "width": { const n = Number(args.width); if (!Number.isSafeInteger(n) || n < 1 || n > 64) throw new Error("width: how many turns at once, 1 to 64"); return (t) => width(t, line, n); }
			case "cap": { const entry = need("entry"), ms = parseSpan(String(args.cap ?? "")); if (ms === undefined) throw new Error("cap needs a time from the turn's start, such as 45m"); return (t) => cap(t, line, entry, ms); }
			case "remove": return (t) => remove(t, line);
			case "yield": { const why = need("why"); return (t) => askYield(t, line, args.entry, why, now); }
			case "suggest": { const why = need("why"), ids = Array.isArray(args.entries) ? args.entries.map(String) : []; return (t) => suggest(t, line, ids, why); }
			case "drop": { const entry = need("entry"), why = need("why"); return (t) => drop(t, line, entry, why, now); }
		}
	})();
	return { text: `${await changed(env.open(line), work)}.`, details: { line, op } };
}
