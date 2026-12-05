import type { ServerLook } from "./server-look.ts";
import type { MainPark } from "./server/parkall.ts";
import { type Parking, parkText } from "./park.ts";

// `/boss park [all]` and `/boss unpark [all]` (docs/how-it-works.md#park-and-unpark): the boss's typed input only, like every /boss command. Bare, it acts on this main's own subagents
// (park.ts); with `all`, the sb server asks every live main on this computer to do the same in its own process (server/parkall.ts), and each main is listed with what it did.

/** What Tab completes after /boss. */
export const PARK_ARGUMENTS: Record<string, string> = {
	park: "Park this main's running subagents to relieve the machine's load: record them, then cancel them (their worktrees and commits stay)",
	"park all": "Park the subagents of every main on this computer, each in its own main",
	unpark: "Resume the subagents this main parked; each is told its monitors and loops are gone",
	"unpark all": "Resume the parked subagents of every main on this computer",
};
export const PARK_ALL_MS = 120_000;

/** One line per main of `/boss park all`'s answer. */
export function allText(op: "park" | "unpark", mains: MainPark[]): string {
	if (!mains.length) return "No main runs on this computer.";
	const verb = op === "park" ? "parked" : "asked to resume";
	const line = (m: MainPark) => {
		const where = `${m.name} (in ${m.base})`;
		if (m.skipped === "older") return `${where}: skipped, its pi-straw-boss is older than the park.`;
		if (m.skipped) return `${where}: skipped, its session has not reached the sb server.`;
		if (!m.result) return `${where}: failed, ${m.error ?? "no answer"}.`;
		const r = m.result, extra = [r.skipped.length ? `skipped ${r.skipped.join(", ")}` : "", r.failed.length ? `failed ${r.failed.join(", ")}` : ""].filter(Boolean).join("; ");
		return `${where}: ${verb} ${r.count}${r.names.length ? ` (${r.names.join(", ")})` : ""}${extra ? `; ${extra}` : ""}.`;
	};
	return [`${op === "park" ? "Park" : "Unpark"} on every main:`, ...mains.map((m) => `  ${line(m)}`)].join("\n");
}

/** Runs the command when `line` is one of the four; false for any other line. */
export async function runPark(line: string, d: { parking?: Parking; server?: ServerLook; session?: Parameters<Parking["park"]>[0]; tell(text: string, level?: "info" | "warning" | "error"): void }): Promise<boolean> {
	const m = /^(park|unpark)(\s+all)?$/.exec(line);
	if (!m) return false;
	const op = m[1] as "park" | "unpark";
	if (m[2]) {
		if (!d.server) return (d.tell("The sb server is not available in this session.", "warning"), true);
		const r = await d.server.ask({ cmd: "park-all", op }, { start: "never", timeoutMs: PARK_ALL_MS });
		if (!r.ok) return (d.tell(String(r.error ?? "no answer").startsWith("unknown command") ? "The sb server runs a pi-straw-boss older than the park: restart it (/boss server restart), then try again." : `The sb server did not ${op} the mains: ${String(r.error ?? "no answer")}`, "error"), true);
		return (d.tell(allText(op, (r.mains ?? []) as MainPark[])), true);
	}
	if (!d.parking) return (d.tell("This session parks no subagents: sb's subagent host does not run here.", "warning"), true);
	const r = await (op === "park" ? d.parking.park(d.session) : d.parking.unpark(d.session));
	d.tell(parkText(r), r.failed.length ? "warning" : "info");
	return true;
}
