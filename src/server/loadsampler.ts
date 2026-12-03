import { execFile } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { availableParallelism, cpus, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { type Pressure, type PressureState, pressureOf } from "../capacity.ts";
import { busyShare, cpuTimes, meminfo, swapUsedMb } from "./load.ts";

// The local load monitor (docs/specs/2026-12-03-priority-load.md §8): once a minute, inside the sb server, on an unref'd timer, it reads the machine's CPU and memory and the server's own cost with Node
// built-ins only, gives the pressure level (capacity.ts `pressureOf`), and appends one JSON line to `<state dir>/capacity/load/<YYYY-MM-DD>.jsonl` (local date, kept 14 days). Nothing waits on it yet.
// What it reads, per platform: the load per core on macOS and Linux, the busy share of `os.cpus()` deltas on Windows (whose load is [0,0,0]); the memory available from `process.availableMemory()`,
// or `/proc/meminfo` on Linux, which gives the swap too; macOS swap through one `sysctl` every 10 minutes, the only spawn. Every reading is fail-soft: one that throws, is not a number, or does not exist
// on the platform is unknown, which counts as green, and is logged once per server run. A sample still running when the next is due is skipped, and nothing is thrown out of the sampler.

export const SAMPLE_MS = 60_000, SWAP_EVERY_MS = 10 * 60_000, PRESSURE_LOG_MS = 10 * 60_000, KEEP_DAYS = 14, HEALTH_LAG_MS = 1000;
/** One line of a day file. Every reading but the time and the level may be missing: it was unknown. */
export interface LoadSample { t: string; load1?: number; cores?: number; busyPct?: number; memPct?: number; swapMb?: number; level: Pressure; serverCpuPct?: number; serverRssMb?: number; lagP99Ms?: number; lagMaxMs?: number }
type CpuInfo = { times: { user: number; nice: number; sys: number; idle: number; irq: number } };
export interface SamplerOs { loadavg(): number[]; cores(): number; cpus(): CpuInfo[]; totalmem(): number; availableMemory(): number }
export interface SamplerSelf { cpu(): { user: number; system: number }; rss(): number; /** The event loop's delay since the last call, in ms, and a reset; undefined when it cannot be read. */ lag(): { p99?: number; max?: number } | undefined }
export interface SamplerDeps {
	/** `<state dir>/capacity/load`. */
	dir: string;
	now(): number;
	log(event: string, facts: Record<string, string | number | boolean>): void;
	platform?: NodeJS.Platform;
	os?: Partial<SamplerOs>;
	/** A text file read whole (Linux: `/proc/meminfo`). */
	readText?(file: string): Promise<string>;
	/** macOS: `sysctl -n vm.swapusage`'s output. */
	swap?(): Promise<string>;
	self?: Partial<SamplerSelf>;
	keepDays?: number;
}
export interface LoadSampler {
	/** One sample: read, levelled, logged and written; undefined when the last is still running. Never rejects. */
	sample(): Promise<LoadSample | undefined>;
	/** The last sample and when it was taken. */
	latest(): { at: number; sample: LoadSample } | undefined;
	stop(): void;
}
type Metric = "cpu" | "mem" | "meminfo" | "swap" | "serverCpu" | "serverRss" | "lag";

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const round = (n: number, places = 1) => Math.round(n * 10 ** places) / 10 ** places;
/** `YYYY-MM-DD` of the local date: the day files roll at this machine's midnight. */
export const dayOf = (at: number) => ((d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`)(new Date(at));
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const realOs: SamplerOs = { loadavg, cores: availableParallelism, cpus, totalmem, availableMemory: () => process.availableMemory() };
const sysctlSwap = () => new Promise<string>((resolve, reject) => void execFile("/usr/sbin/sysctl", ["-n", "vm.swapusage"], { timeout: 2000, encoding: "utf8" }, (error, out) => (error ? reject(error) : resolve(out))));
/** The event loop's delay (perf_hooks' native histogram, nothing allocated per sample), its own and apart from the cost meter's, reset at each read. */
function loopDelay(): { lag: SamplerSelf["lag"]; stop(): void } | undefined {
	try {
		const h = monitorEventLoopDelay({ resolution: 20 });
		h.enable();
		return { lag: () => { const out = h.count > 0 ? { p99: Math.round(h.percentile(99) / 1e6), max: Math.round(h.max / 1e6) } : undefined; h.reset(); return out; }, stop: () => h.disable() };
	} catch {
		return undefined;
	}
}

export function createLoadSampler(d: SamplerDeps): LoadSampler {
	const platform = d.platform ?? process.platform, os = { ...realOs, ...d.os }, keep = d.keepDays ?? KEEP_DAYS, delay = d.self?.lag ? undefined : loopDelay();
	const self: SamplerSelf = { cpu: () => process.cpuUsage(), rss: () => process.memoryUsage.rss(), lag: delay?.lag ?? (() => undefined), ...d.self };
	const told = new Set<Metric | "file">();
	let busy = false, state: PressureState | undefined, last: { at: number; sample: LoadSample } | undefined, lastCpu: { idle: number; total: number } | undefined, lastSelf: { at: number; used: number } | undefined;
	let swapAt: number | undefined, swapMb: number | undefined, day: string | undefined, logged: { level: Pressure; at: number } | undefined;
	const unknown = (metric: Metric, why: unknown): undefined => {
		if (!told.has(metric)) (told.add(metric), d.log("load-metric-unknown", { metric, platform, why: String(why instanceof Error ? why.message : why).replace(/\s+/g, " ").slice(0, 200) }));
		return undefined;
	};
	/** One reading in its own try: what throws or fails `ok` is unknown. */
	const read = <T>(metric: Metric, take: () => T, ok: (v: T) => boolean = isNum): T | undefined => {
		try { const v = take(); return ok(v) ? v : unknown(metric, `not a number: ${String(v)}`); } catch (error) { return unknown(metric, error); }
	};
	const readAsync = async <T>(metric: Metric, take: () => Promise<T>, ok: (v: T) => boolean = isNum): Promise<T | undefined> => {
		try { const v = await take(); return ok(v) ? v : unknown(metric, `not a number: ${String(v)}`); } catch (error) { return unknown(metric, error); }
	};
	const memOf = () => read("mem", () => round((os.availableMemory() / os.totalmem()) * 100), (v) => isNum(v) && v >= 0 && v <= 100);

	async function memory(now: number): Promise<{ memPct?: number | undefined; swapMb?: number | undefined }> {
		if (platform === "linux") {
			const text = await readAsync("meminfo", () => (d.readText ?? ((f) => readFile(f, "utf8")))("/proc/meminfo"), (v) => typeof v === "string"), m = text !== undefined ? meminfo(text) : undefined;
			if (m && m.memPct === undefined) unknown("meminfo", "no MemTotal or MemAvailable"); // the memory falls back to availableMemory
			if (m && m.swapMb === undefined) unknown("swap", "no SwapTotal or SwapFree");
			return { memPct: m?.memPct ?? memOf(), swapMb: m?.swapMb };
		}
		if (platform !== "darwin") return (unknown("swap", `not read on ${platform}`), { memPct: memOf() });
		if (swapAt === undefined || now - swapAt >= SWAP_EVERY_MS) (swapAt = now, swapMb = await readAsync("swap", async () => swapUsedMb(await (d.swap ?? sysctlSwap)())));
		return { memPct: memOf(), swapMb };
	}

	async function take(): Promise<LoadSample> {
		const now = d.now(), cores = read("cpu", () => os.cores(), (n) => isNum(n) && n > 0);
		let load1: number | undefined, busyPct: number | undefined;
		if (platform === "win32") {
			const t = read("cpu", () => cpuTimes(os.cpus()), (v) => v !== undefined);
			busyPct = t && lastCpu ? busyShare(lastCpu, t) : undefined;
			lastCpu = t;
		} else load1 = read("cpu", () => os.loadavg()[0]);
		const { memPct, swapMb: swap } = await memory(now);
		const used = read("serverCpu", () => ((u) => u.user + u.system)(self.cpu())), rss = read("serverRss", () => self.rss()), lag = read("lag", () => self.lag(), () => true);
		const serverCpuPct = used !== undefined && lastSelf && now > lastSelf.at ? round(((used - lastSelf.used) / 1000 / (now - lastSelf.at)) * 100) : undefined;
		lastSelf = used !== undefined ? { at: now, used } : undefined;
		state = pressureOf(state, { load1, cores, busyPct, memPct }, now);
		const facts = { ...(load1 !== undefined ? { load1: round(load1, 2) } : {}), ...(cores !== undefined ? { cores } : {}), ...(busyPct !== undefined ? { busyPct } : {}), ...(memPct !== undefined ? { memPct } : {}), ...(swap !== undefined ? { swapMb: swap } : {}) };
		const sample: LoadSample = {
			t: new Date(now).toISOString(), ...facts, level: state.level, ...(serverCpuPct !== undefined ? { serverCpuPct } : {}), ...(rss !== undefined ? { serverRssMb: Math.round(rss / 1048576) } : {}),
			...(isNum(lag?.p99) ? { lagP99Ms: lag.p99 } : {}), ...(isNum(lag?.max) ? { lagMaxMs: lag.max } : {}),
		};
		if (!logged || logged.level !== state.level || now - logged.at >= PRESSURE_LOG_MS) (d.log("capacity-pressure", { level: state.level, ...facts }), (logged = { level: state.level, at: now }));
		if ((sample.lagMaxMs ?? 0) > HEALTH_LAG_MS) d.log("server-health", { lagMaxMs: sample.lagMaxMs!, ...(serverCpuPct !== undefined ? { cpuPct: serverCpuPct } : {}), ...(sample.serverRssMb !== undefined ? { rssMb: sample.serverRssMb } : {}) });
		last = { at: now, sample };
		await write(now, sample);
		return sample;
	}

	/** Appends the line; a new day makes the folder and drops the files older than `keep` days. A failure is logged once and costs only the line. */
	async function write(now: number, sample: LoadSample): Promise<void> {
		try {
			const name = dayOf(now);
			if (name !== day) {
				await mkdir(d.dir, { recursive: true, mode: 0o700 });
				const cut = ((t) => dayOf(new Date(t.getFullYear(), t.getMonth(), t.getDate() - keep, 12).getTime()))(new Date(now));
				for (const f of await readdir(d.dir)) if (DAY_FILE.test(f) && f.slice(0, 10) < cut) await unlink(join(d.dir, f)).catch(() => undefined);
				day = name;
			}
			await appendFile(join(d.dir, `${name}.jsonl`), `${JSON.stringify(sample)}\n`, { mode: 0o600 });
		} catch (error) {
			if (!told.has("file")) (told.add("file"), d.log("load-write-failed", { text: String((error as Error).message).slice(0, 200) }));
		}
	}

	return {
		async sample() {
			if (busy) return undefined;
			busy = true;
			try { return await take(); } catch (error) { d.log("load-sample-failed", { text: String((error as Error).message).slice(0, 200) }); return undefined; } finally { busy = false; }
		},
		latest: () => last,
		stop: () => delay?.stop(),
	};
}

/** The sampler of this server: one sample now and one a minute on an unref'd timer. Returns it with its stop. */
export function startLoadSampler(d: SamplerDeps & { every?: number }): LoadSampler {
	const sampler = createLoadSampler(d), timer = setInterval(() => void sampler.sample(), d.every ?? SAMPLE_MS);
	timer.unref?.();
	void sampler.sample();
	return { ...sampler, stop: () => (clearInterval(timer), sampler.stop()) };
}
