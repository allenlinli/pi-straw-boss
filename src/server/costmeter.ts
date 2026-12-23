import { monitorEventLoopDelay } from "node:perf_hooks";

// What the sb server spends its time on (S7 of docs/specs/2026-12-03-priority-load.md): each periodic job and each kind of control request is timed (count and total wall time, from its
// start to the end of its promise), and one `server-cost` line every 10 minutes names the five dearest with the server's own CPU share, its memory and the longest stall of its event loop.
// A reading that a platform does not give is left out of the line, once; the meter never throws into what it measures.

export const COST_EVERY_MS = 10 * 60_000;
/** The most job names one window keeps: a request's command is the caller's word, so names past this share one row. */
const MAX_JOBS = 64;
const NAME = /^[a-z][a-z0-9:-]{0,47}$/;
const PERIODIC = [
	"gui-tick", "gui-pool", "gui-trains", "gui-load", "capacity-tick", "capacity-read", "capacity-pool",
	"tower-refresh", "tower-publish", "tower-revoke", "tower-workers", "tower-dead", "tower-look", "tower-stow", "tower-standing", "tower-watch",
] as const;
const periodicNames = new Set<string>(PERIODIC);
export type JobMeter = Pick<CostMeter, "run">;

/** Wrap the work itself, not callers waiting on a shared reading or the turn before it in a queue. */
export function metered<A extends unknown[], R>(meter: JobMeter | undefined, job: typeof PERIODIC[number], work: (...args: A) => R): (...args: A) => R {
	return meter ? (...args) => meter.run(job, () => work(...args)) : work;
}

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

/** A reader of the shared histogram: its own window since its last read (the longest stall, and the 99th percentile's highest of the drains in it), and its stop. */
export interface LagReader { read(): number | undefined; window(): { p99: number; max: number } | undefined; stop(): void }
type Histogram = Pick<ReturnType<typeof monitorEventLoopDelay>, "enable" | "disable" | "reset" | "max" | "count" | "percentile">;
/**
 * One event-loop histogram for the whole server (review F002): perf_hooks' native one at 20 ms, 50 wakeups a second (3,000 a minute), made on the first reader and disabled with the last. Each reader
 * (the cost meter every 10 minutes, the load sampler every minute) keeps its own window: a read drains the histogram into every reader's window and resets it, so no reader's reset hides a stall from another.
 * A window's p99 is the highest p99 of the drains in it, an upper bound; its max is exact.
 */
export function sharedLoopDelay(make: () => Histogram = () => monitorEventLoopDelay({ resolution: 20 })) {
	let h: Histogram | undefined;
	const windows = new Set<{ p99: number; max: number }>();
	const drain = () => {
		if (h && h.count > 0) {
			const max = h.max / 1e6, p99 = h.percentile(99) / 1e6;
			if (Number.isFinite(max) && Number.isFinite(p99)) for (const w of windows) (w.max = Math.max(w.max, max), w.p99 = Math.max(w.p99, p99));
		}
		h?.reset();
	};
	return {
		reader(): LagReader {
			if (!h) (h = make(), h.enable());
			const w = { p99: 0, max: 0 };
			windows.add(w);
			const window = () => {
				drain();
				const out = w.max > 0 ? { p99: Math.round(w.p99), max: Math.round(w.max) } : undefined;
				w.p99 = w.max = 0;
				return out;
			};
			return { window, read: () => window()?.max, stop: () => { windows.delete(w); if (!windows.size && h) (h.disable(), (h = undefined)); } };
		},
	};
}
const serverLag = sharedLoopDelay();
/** A reader of the server's one event-loop histogram (`sharedLoopDelay`); undefined where it cannot be made. */
export function loopLag(): LagReader | undefined {
	try {
		return serverLag.reader();
	} catch {
		return undefined;
	}
}

export function createCostMeter(d: CostDeps): CostMeter {
	const cpu = d.cpu ?? (() => process.cpuUsage()), rss = d.rss ?? (() => process.memoryUsage.rss()), every = d.everyMs ?? COST_EVERY_MS;
	let jobs = new Map<string, { n: number; ms: number }>(), since = d.now(), cpuAt = safe(cpu);
	const add = (job: string, ms: number) => {
		// Keep room for the fixed breakdown even when arbitrary request names fill the window first.
		const name = NAME.test(job) && (jobs.has(job) || jobs.size < MAX_JOBS - PERIODIC.length || periodicNames.has(job)) ? job : "other";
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
			const rows = [...jobs].sort((a, b) => b[1].ms - a[1].ms);
			const show = (entries: typeof rows) => entries.map(([name, r]) => `${name} ${r.n}x ${Math.round(r.ms)}ms`).join(", ");
			const top = show(rows.slice(0, 5)), periodic = show(rows.filter(([name]) => periodicNames.has(name)));
			const cpuPct = used && cpuAt ? Math.round(((used.user + used.system - cpuAt.user - cpuAt.system) / 1000 / window) * 1000) / 10 : undefined;
			d.log("server-cost", {
				windowMs: window, jobs: jobs.size, calls: [...jobs.values()].reduce((n, r) => n + r.n, 0), ...(cpuPct !== undefined ? { cpuPct } : {}), ...(mem !== undefined ? { rssMb: Math.round(mem / 1048576) } : {}), ...(lag !== undefined ? { lagMaxMs: lag } : {}), top: top || "none", ...(periodic && { periodic }),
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
