// The pressure figures and readings, a leaf both capacity.ts (the levels) and redwhy.ts (the words) import, so neither imports the other.
const MIN = 60_000;
/** Recheck wall time even on a cached device row. */
export const redSpan = (start: number | undefined, now: number): number => start !== undefined && Number.isSafeInteger(start) && start > 0 && start <= now && now - start < 7 * 1440 * MIN ? 5 * MIN : PRESSURE.redMs;
export type MemorySignal = "swapPct" | "swapGrowPct" | "psiSome60" | "psiFull60";
export interface PressureReading extends Partial<Record<MemorySignal, number | undefined>> { redTrialStart?: number; load1?: number | undefined; cores?: number | undefined; busyPct?: number | undefined; memPct?: number | undefined; /** Taken within 5 awake minutes of a wake (loadsampler.ts): it enters and leaves no level. */ waking?: boolean | undefined }
/** Enter and leave figures (load per core, busy %, memory % available) and the times: amber on 2 samples, red held 3 min; amber leaves to green after 5 min clear, red to amber after 10; each holds its dwell. */
export const PRESSURE = { amber: { perCore: 1, busy: 85, mem: 25, signals: { swapGrowPct: 2, swapPct: 50, psiSome60: 10 } }, amberOut: { perCore: 0.85, busy: 75, mem: 30, signals: { swapGrowPct: 1, swapPct: 40, psiSome60: 5 } }, red: { perCore: 2, busy: 97, mem: 10, signals: { swapGrowPct: 5, psiFull60: 5 } }, redOut: { perCore: 1.75, busy: 90, mem: 13, signals: { swapGrowPct: 2.5, psiFull60: 2 } }, amberSamples: 2, redHoldMs: 3 * MIN, amberMs: 5 * MIN, redMs: 10 * MIN } as const;
