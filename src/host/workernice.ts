import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dutyOfAgent } from "../duty.ts";

// Workers start below normal CPU priority (S6 of docs/specs/2026-12-03-priority-load.md): the test suites, builds and type-checks a worker runs inherit it, so under contention the scheduler serves
// the sb server, the broker, the towers and interactive sessions first; on an idle machine niced work runs at full speed. Only a `worker` launch is niced; mains, towers, scouts, planners and
// reviewers keep normal priority. The launch script lowers its own shell (renice on `$$`) before it starts pi, and a missing or refused renice, or Windows, leaves the launch as it was.

/** The niceness a worker's launch takes unless `capacity.workerNice` says otherwise. */
export const WORKER_NICE = 10;

/** `capacity.workerNice` of `<state dir>/config.json`: a whole number 0 to 19 (0 turns it off); anything else, or no readable file, is 10. Read at each launch, so a change applies to the next one. */
export function readWorkerNice(stateDir: string): number {
	let v: unknown;
	try {
		v = (JSON.parse(readFileSync(join(stateDir, "config.json"), "utf8").replace(/^\uFEFF/, "")) as { capacity?: { workerNice?: unknown } } | null)?.capacity?.workerNice;
	} catch { /* none, or not JSON: the default */ }
	return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 19 ? (v as number) : WORKER_NICE;
}

/** The agent a launch line names (`PI_SUBAGENT_AGENT='worker'`, as the engine quotes it), or undefined. */
export function agentOf(command: string): string | undefined {
	const m = /(?:^|\s)PI_SUBAGENT_AGENT='((?:[^']|'\\'')*)'(?=\s|$)/.exec(command);
	return m?.[1]?.replace(/'\\''/g, "'");
}

/** The script line that lowers a worker launch to `nice`, or none: not a worker, `nice` 0, or Windows (Git Bash has no renice). The line never fails the script. */
export function niceLine(command: string, nice: number, platform: NodeJS.Platform): string | undefined {
	if (platform === "win32" || !(nice > 0) || dutyOfAgent(agentOf(command)) !== "worker") return undefined;
	return `renice -n ${nice} -p $$ >/dev/null 2>&1 || true`;
}
