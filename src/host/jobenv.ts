import { readFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";

interface Capacity { heavySlots?: unknown; jobThreads?: unknown }
const whole = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

export function jobThreads(cap: Capacity, cores: number, memoryGiB: number): number {
	if (whole(cap.jobThreads)) return cap.jobThreads;
	const automatic = Math.max(1, Math.min(8, Math.floor(cores / 4), Math.floor(memoryGiB / 12)));
	// Disabling slot admission does not disable the per-job cap.
	const slots = whole(cap.heavySlots) && cap.heavySlots > 0 ? cap.heavySlots : automatic;
	return Math.max(1, Math.floor(cores / slots));
}

export function readJobThreads(stateDir: string): number {
	let cap: Capacity = {};
	try { cap = JSON.parse(readFileSync(join(stateDir, "config.json"), "utf8").replace(/^\uFEFF/, ""))?.capacity ?? {}; } catch { /* use hardware defaults */ }
	return jobThreads(cap, availableParallelism(), totalmem() / 2 ** 30);
}

export function jobExports(threads: number): string | undefined {
	if (!whole(threads) || threads === 0) return undefined;
	const names = ["SB_JOB_THREADS", "VITEST_MAX_THREADS", "VITEST_MAX_FORKS", "VITEST_MAX_WORKERS", "PYTEST_XDIST_AUTO_NUM_WORKERS", "DOTNET_PROCESSOR_COUNT", "GOMAXPROCS", "CARGO_BUILD_JOBS", "CMAKE_BUILD_PARALLEL_LEVEL", "RAYON_NUM_THREADS", "OMP_NUM_THREADS", "MAKEFLAGS", "UV_THREADPOOL_SIZE"];
	return names.map(name => {
		const value = name === "MAKEFLAGS" ? `-j${threads}` : name === "UV_THREADPOOL_SIZE" ? Math.min(4, threads) : threads;
		return `: "\${${name}:=${value}}"; export ${name}`;
	}).join("\n");
}
