import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { rec } from "../activity/facts.ts";

const QUIET_MS = 5 * 60_000;
type Notice = { monitorId: string; status: "unknown" } | {
	monitorId: string; status: "completed" | "error" | "stopped"; exitCode?: number; reason?: "manual" | "timeout";
};
const idOf = (d: unknown) => rec(d) && typeof d.monitorId === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(d.monitorId) ? d.monitorId : undefined;

function line(n: Notice) {
	const prefix = `Monitor #${n.monitorId}:`;
	if (n.status === "unknown") return `${prefix} status unknown after five quiet minutes. The job may still be running.`;
	return `${prefix} ${n.status}${n.reason ? ` (${n.reason})` : ""}; ${n.exitCode === undefined ? "no exit code, command result unknown" : `exit code ${n.exitCode}`}.${n.status === "stopped" ? " A stop does not prove the process exited." : ""}`;
}
const recovery = "Check the original process, receipt, logs or verification witness for this job and revision. A later onDone describes the same execution. Even a nonzero exit can leave side effects. If the process may still be running or the result or side effects are uncertain, tell the owner; do not rerun. A retry needs authority and a reason. This notice neither grants permission nor changes the review turn.";

/** Monitor IDs belong to this session's bus. A job can outlive a run, but only the run observing its end can report it. */
export function reviewMonitors(pi: ExtensionAPI, now: () => number) {
	const jobs = new Map<string, number | "reminded" | "finished">();
	let run: Map<string, Notice> | undefined;
	const off: (() => void)[] = [];
	const reset = () => {
		for (const unsubscribe of off.splice(0)) unsubscribe();
		jobs.clear();
		run = undefined;
	};
	const activity = (d: unknown, start = false) => {
		const id = idOf(d);
		if (id && (typeof jobs.get(id) === "number" || (start && !jobs.has(id)))) jobs.set(id, now());
	};
	const finish = (d: unknown) => {
		const monitorId = idOf(d);
		if (!monitorId || !jobs.has(monitorId) || jobs.get(monitorId) === "finished" || !rec(d)) return;
		const { status, exitCode, reason } = d;
		if (status !== "completed" && status !== "error" && status !== "stopped") return;
		jobs.set(monitorId, "finished");
		run?.set(monitorId, { monitorId, status,
			...(typeof exitCode === "number" && Number.isSafeInteger(exitCode) && { exitCode }),
			...(status === "stopped" && (reason === "manual" || reason === "timeout") && { reason }),
		});
	};
	pi.on("session_start", () => {
		reset();
		off.push(pi.events.on("monitor:started", d => activity(d, true)), pi.events.on("monitor:output", activity),
			pi.events.on("monitor:signal", activity), pi.events.on("monitor:finished", finish));
	});
	pi.on("session_shutdown", reset);
	const begin = () => { run ??= new Map(); };
	pi.on("before_agent_start", begin);
	pi.on("agent_start", begin);
	pi.on("agent_settled", () => { run = undefined; });

	return (signal?: AbortSignal) => {
		const pending = run ??= new Map<string, Notice>();
		// Only thread_wait checks for silence. A server boundary can discover several quiet jobs at once.
		const ready = () => {
			if (run !== pending) return true;
			const at = now();
			for (const [monitorId, last] of jobs) if (typeof last === "number" && at - last >= QUIET_MS) {
				jobs.set(monitorId, "reminded");
				pending.set(monitorId, { monitorId, status: "unknown" });
			}
			return pending.size > 0;
		};
		ready(); // Keep a due reminder through a rejected preview. A finish can still replace it.
		return { ready, include(text: string, details: Record<string, unknown>): [string, Record<string, unknown>] {
			if (signal?.aborted || run !== pending) throw new Error("Operation aborted");
			if (!ready()) return [text, details];
			const monitors = [...pending.values()];
			const message = [text, ...monitors.map(line), recovery].join("\n");
			pending.clear();
			return [message, { ...details, monitors }];
		} };
	};
}
