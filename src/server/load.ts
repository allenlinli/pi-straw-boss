import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { availableParallelism, loadavg } from "node:os";

// The machine's load, and the waits on the sb server that stretch with it (docs/how-it-works.md, A slow sb server). On 2026-11-29 and 11-30 the load was 4 to 5.5 per core: the server answered its hello in
// 3 to 8 s, past the fixed 2 s and 5 s windows, and the server's own 30 s without a poll ended runs that were only waiting for it.

/** The 1-minute load per available core (0 on Windows, where Node reports no load). */
export const systemLoadPerCore = () => loadavg()[0]! / availableParallelism();
/** How much longer a wait on the sb server is under load: the load per core, at least 1 and at most 4. */
export const loadFactor = (perCore: number) => (Number.isFinite(perCore) ? Math.min(4, Math.max(1, perCore)) : 1);
/** `ms` stretched by the load (`loadFactor`). */
export const underLoad = (ms: number, perCore = systemLoadPerCore()) => Math.round(ms * loadFactor(perCore));

// The readings of the local load monitor (loadsampler.ts, docs/specs/2026-12-03-priority-load.md §8), parsed from what the platform gives with no process spawned (but macOS swap). Each answers
// undefined for what it cannot read; the sampler counts that as unknown.

/** The summed CPU times of every core, idle and in all, from one `os.cpus()`; none for an empty or unreadable list. */
export function cpuTimes(cpus: readonly { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[]): { idle: number; total: number } | undefined {
	let idle = 0, total = 0;
	for (const { times: t } of cpus) (idle += t.idle, total += t.user + t.nice + t.sys + t.idle + t.irq);
	return cpus.length && Number.isFinite(total) && total > 0 ? { idle, total } : undefined;
}
/** The busy share of all cores between two `cpuTimes`, in percent (Windows, where the load is `[0,0,0]`); none when no time passed. */
export function busyShare(a: { idle: number; total: number }, b: { idle: number; total: number }): number | undefined {
	const total = b.total - a.total, idle = b.idle - a.idle;
	return total > 0 && idle >= 0 && idle <= total ? Math.round((1 - idle / total) * 1000) / 10 : undefined;
}
/** `/proc/meminfo` (Linux): the memory available in percent of the total, and the swap in use in MB; each left out when its lines are missing. */
export function meminfo(text: string): { memPct?: number; swapMb?: number; swapPct?: number } {
	const kb = (key: string) => ((m) => (m ? Number(m[1]) : undefined))(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text));
	const total = kb("MemTotal"), avail = kb("MemAvailable"), swapTotal = kb("SwapTotal"), swapFree = kb("SwapFree");
	return {
		...(total && Number.isFinite(total) && swapTotal !== undefined && Number.isFinite(swapTotal) && swapFree !== undefined && swapFree <= swapTotal ? { swapPct: (swapTotal - swapFree) / total * 100 } : {}),
		...(total && Number.isFinite(total) && avail !== undefined && avail <= total ? { memPct: Math.round((avail / total) * 1000) / 10 } : {}),
		...(swapTotal !== undefined && swapFree !== undefined && swapFree <= swapTotal && Number.isFinite(swapTotal) ? { swapMb: Math.round((swapTotal - swapFree) / 1024) } : {}),
	};
}
export async function allocatedSwap(list: (dir: string) => Promise<string[]> = readdir, bytes: (file: string) => Promise<number> = async file => (await stat(file)).size) {
	const dir = "/System/Volumes/VM", names = await list(dir);
	let sum = 0;
	for (const name of names) if (name.startsWith("swapfile")) sum += await bytes(join(dir, name));
	return sum;
}

export function psi60(text: string, kind: "some" | "full") {
	const field = text.split("\n").find(line => line.startsWith(`${kind} `))?.split(/\s+/).find(token => token.startsWith("avg60="));
	const value = field?.slice(6);
	return value && /^\d+(\.\d+)?$/.test(value) ? Number(value) : undefined;
}

/** `sysctl -n vm.swapusage` (macOS): `total = 14336.00M  used = 12902.50M  free = 1433.50M  (encrypted)`, the used part in MB. */
export function swapUsedMb(text: string): number | undefined {
	const m = /used = ([\d.]+)([KMG])/.exec(text), n = m ? Number(m[1]) * { K: 1 / 1024, M: 1, G: 1024 }[m[2] as "K" | "M" | "G"] : undefined;
	return n !== undefined && Number.isFinite(n) ? Math.round(n * 10) / 10 : undefined;
}
