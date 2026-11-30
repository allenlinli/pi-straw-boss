import { availableParallelism, loadavg } from "node:os";

// The machine's load, and the waits on the sb server that stretch with it (docs/how-it-works.md, A slow sb server). On 2026-11-29 and 11-30 the load was 4 to 5.5 per core: the server answered its hello in
// 3 to 8 s, past the fixed 2 s and 5 s windows, and the server's own 30 s without a poll ended runs that were only waiting for it.

/** The 1-minute load per available core (0 on Windows, where Node reports no load). */
export const systemLoadPerCore = () => loadavg()[0]! / availableParallelism();
/** How much longer a wait on the sb server is under load: the load per core, at least 1 and at most 4. */
export const loadFactor = (perCore: number) => (Number.isFinite(perCore) ? Math.min(4, Math.max(1, perCore)) : 1);
/** `ms` stretched by the load (`loadFactor`). */
export const underLoad = (ms: number, perCore = systemLoadPerCore()) => Math.round(ms * loadFactor(perCore));
