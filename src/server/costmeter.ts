import { monitorEventLoopDelay } from "node:perf_hooks";

// What the sb server spends its time on (S7 of docs/specs/2026-12-03-priority-load.md): each periodic job and each kind of control request is timed (count and total wall time, from its
// start to the end of its promise), and one `server-cost` line every 10 minutes names the five dearest with the server's own CPU share, its memory and the longest stall of its event loop.
// A reading that a platform does not give is left out of the line, once; the meter never throws into what it measures.

export const COST_EVERY_MS = 10 * 60_000;
/** The most job names one window keeps: a request's command is the caller's word, so names past this share one row. */
const MAX_JOBS = 64;
const NAME = /^[a-z][a-z0-9:-]{0,47}$/;

export interface CostDeps {
	now(): number;
	log(event: string, facts: Record<string, number | string | boolean>): void;
	/** The process's CPU time so far, in microseconds (process.cpuUsage). */
	cpu?: () => { user: number; system: number };
	/** The process's resident memory in bytes (process.memoryUsage.rss). */
	rss?: () => number;
	/** The longest event-loop stall since the last call, in ms, and a reset; undefined where it cannot be read. */
	lag?: () => number | undefined;
	everyMs?: number;
}
export interface CostMeter {
	/** Times `work` under `job`: a promise is timed until it settles. What `work` returns or throws passes through unchanged. */
	run<T>(job: string, work: () => T): T;
	/** Writes the line when its 10 minutes have passed (called on a timer; a call before then does nothing). */
	tick(): void;
}

/** The event loop's longest stall per window (perf_hooks' native histogram, no allocation per sample), and its stop; undefined where it cannot be made. */
export function loopLag(): { read(): number | undefined; stop(): void } | undefined {
	try {
		const h = monitorEventLoopDelay({ resolution: 20 });
		h.enable();
		return {
			read: () => {
				const max = h.max / 1e6;
				h.reset();
				return Number.isFinite(max) && max > 0 ? Math.round(max) : undefined;
			},
			stop: () => h.disable(),
		};
	} catch {
		return undefined;
	}
}

export function createCostMeter(d: CostDeps): CostMeter {
	const cpu = d.cpu ?? (() => process.cpuUsage()), rss = d.rss ?? (() => process.memoryUsage.rss()), every = d.everyMs ?? COST_EVERY_MS;
	let jobs = new Map<string, { n: number; ms: number }>(), since = d.now(), cpuAt = safe(cpu);
	const add = (job: string, ms: number) => {
		const name = NAME.test(job) && (jobs.has(job) || jobs.size < MAX_JOBS) ? job : "other";
		const row = jobs.get(name) ?? { n: 0, ms: 0 };
		row.n++;
		row.ms += Math.max(0, ms);
		jobs.set(name, row);
	};
	return {
		run(job, work) {
			const began = d.now();
			let out: ReturnType<typeof work>;
			try {
				out = work();
			} catch (error) {
				add(job, d.now() - began);
				throw error;
			}
			if (out instanceof Promise) return out.finally(() => add(job, d.now() - began)) as typeof out;
			add(job, d.now() - began);
			return out;
		},
		tick() {
			const now = d.now(), window = now - since;
			if (window < every) return;
			const used = safe(cpu), mem = safe(rss), lag = safe(() => d.lag?.());
			const top = [...jobs].sort((a, b) => b[1].ms - a[1].ms).slice(0, 5).map(([name, r]) => `${name} ${r.n}x ${Math.round(r.ms)}ms`).join(", ");
			const cpuPct = used && cpuAt ? Math.round(((used.user + used.system - cpuAt.user - cpuAt.system) / 1000 / window) * 1000) / 10 : undefined;
			d.log("server-cost", {
				windowMs: window, jobs: jobs.size, calls: [...jobs.values()].reduce((n, r) => n + r.n, 0), ...(cpuPct !== undefined ? { cpuPct } : {}), ...(mem !== undefined ? { rssMb: Math.round(mem / 1048576) } : {}), ...(lag !== undefined ? { lagMaxMs: lag } : {}), top: top || "none",
			});
			jobs = new Map();
			since = now;
			cpuAt = used;
		},
	};
}

function safe<T>(read: () => T): T | undefined {
	try {
		const v = read();
		return typeof v === "number" && !Number.isFinite(v) ? undefined : v;
	} catch {
		return undefined;
	}
}
