import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A box's worker cap moved by a standing main (the boss's decision A2, 2026-12-06): a main with standing duty on a device linked to an unattended box may move the box's worker cap by up to ±2 within
// the box's capacity, without asking the boss; beyond that still goes to the boss. The box keeps it in `<state dir>/capacity/_adjust.json` as a delta from the boss's `capacity.budget` (its base), so a
// repeated call does not drift: the cap is base + delta, inside [max(1, base − 2), base + 2] (the boss's R-F007: never below 1) and under an optional boss-set `capacity.max`. A change of the base voids it
// and removes the file (a `capacity.budget` of 0 in config.json is still unset). No pi and no link imports: capacity.ts reads the budget through `budgetNow`, the box's link sink writes it through `applyAdjust`.

export const ADJUST_FILE = "_adjust.json";
/** How far either way of the boss's budget a standing main may move it. */
export const ADJUST_STEP = 2;
/** Who moved it: the device's id and label, and the main's name. */
export interface AdjustBy { device: string; label: string; main: string }
/** The adjustment as the box keeps it. */
export interface CapAdjust { v: 1; base: number; delta: number; by: AdjustBy; why: string; at: number }
export type AdjustResult = { ok: true; value: number; base: number; delta: number; cleared?: true } | { ok: false; error: string };

const points = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1000 ? v : undefined);
const round = (n: number) => Math.round(n * 100) / 100;
/** `capacity.budget` and `capacity.max` of `<state dir>/config.json`: points over 0, at most 1000; none when unset or not such a number. Read at each call, so a change applies at once. */
export function capacityConfig(stateDir: string): { budget?: number; max?: number; /** The file was read: only then does a base that moved void an adjustment. */ readable?: true } {
	let c: { budget?: unknown; max?: unknown } | undefined;
	try { c = (JSON.parse(readFileSync(join(stateDir, "config.json"), "utf8")) as { capacity?: { budget?: unknown; max?: unknown } }).capacity; } catch { return {}; }
	const budget = points(c?.budget), max = points(c?.max);
	return { readable: true, ...(budget !== undefined ? { budget } : {}), ...(max !== undefined ? { max } : {}) };
}
/** The band a standing main may move the cap in: two points either way of the base, never below 1 (review R-F007; a base of 1 or less has no room down), and at most `max` (which never takes the boss's own base away). */
export const bandOf = (base: number, max?: number) => ({ lo: round(Math.min(base, Math.max(1, base - ADJUST_STEP))), hi: round(Math.max(base, Math.min(base + ADJUST_STEP, max ?? Infinity))) });
const fileOf = (stateDir: string) => join(stateDir, "capacity", ADJUST_FILE);
const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim().slice(0, max) : "");

/**
 * The adjustment in force: none when there is none, it cannot be read, or its base is no longer the boss's `capacity.budget`: the boss moved it, which voids the adjustment, and its file is removed then
 * (review R-F006), so putting the old base back does not revive it. A config.json that cannot be read voids nothing.
 */
export function readAdjust(stateDir: string, cfg = capacityConfig(stateDir)): CapAdjust | undefined {
	let raw: Record<string, unknown>;
	try { raw = JSON.parse(readFileSync(fileOf(stateDir), "utf8")) as Record<string, unknown>; } catch { return undefined; }
	const b = (typeof raw.by === "object" && raw.by !== null ? raw.by : {}) as Record<string, unknown>;
	if (raw.v === 1 && typeof raw.base === "number" && raw.base !== cfg.budget && cfg.readable) return void rmSync(fileOf(stateDir), { force: true });
	if (raw.v !== 1 || typeof raw.base !== "number" || raw.base !== cfg.budget || typeof raw.delta !== "number" || !(Math.abs(raw.delta) <= ADJUST_STEP) || typeof raw.at !== "number") return undefined;
	return { v: 1, base: raw.base, delta: raw.delta, by: { device: text(b.device, 64), label: text(b.label, 40), main: text(b.main, 40) }, why: text(raw.why, 200), at: raw.at };
}
/** The worker cap now: the boss's `capacity.budget` moved by the adjustment in force, clamped to its band (a `capacity.max` set later lowers it); none while the boss set no budget. */
export function budgetNow(stateDir: string): number | undefined {
	const cfg = capacityConfig(stateDir);
	if (cfg.budget === undefined) return undefined;
	const adj = readAdjust(stateDir, cfg), band = bandOf(cfg.budget, cfg.max);
	return adj ? round(Math.min(band.hi, Math.max(band.lo, cfg.budget + adj.delta))) : cfg.budget;
}

/**
 * Moves the cap to the boss's base + `delta` (the box's side, after the link's checks): refused with the reason when the boss set no budget, the delta is more than 2 either way, or base + delta leaves the
 * band; a delta of 0 removes the adjustment. The file is replaced whole, so a crash leaves the old one or the new one.
 */
export function applyAdjust(stateDir: string, req: { delta: number; by: AdjustBy; why: string }, now: number): AdjustResult {
	const cfg = capacityConfig(stateDir), base = cfg.budget, delta = round(req.delta), why = text(req.why, 200);
	if (base === undefined) return { ok: false, error: "this box's config.json sets no capacity.budget, so it has no worker cap to adjust; only the boss sets one" };
	if (!Number.isFinite(delta)) return { ok: false, error: "the change is a number of points, -2 to 2" };
	if (!why) return { ok: false, error: "say why the cap moves" };
	if (Math.abs(delta) > ADJUST_STEP) return { ok: false, error: `a standing main moves the cap at most ${ADJUST_STEP} either way of the boss's capacity.budget (${base}); more than that is the boss's: ask the boss` };
	const band = bandOf(base, cfg.max), value = round(base + delta);
	if (value < band.lo || value > band.hi) return { ok: false, error: `${value} is outside this box's band, ${band.lo} to ${band.hi}${cfg.max !== undefined && value > band.hi ? ` (capacity.max (${cfg.max}) caps it)` : ""}; more than that is the boss's: ask the boss` };
	const file = fileOf(stateDir);
	if (delta === 0) return (rmSync(file, { force: true }), { ok: true, value: base, base, delta: 0, cleared: true });
	const record: CapAdjust = { v: 1, base, delta, by: { device: text(req.by.device, 64), label: text(req.by.label, 40), main: text(req.by.main, 40) }, why, at: now };
	mkdirSync(join(stateDir, "capacity"), { recursive: true, mode: 0o700 });
	const temp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
		renameSync(temp, file);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
	return { ok: true, value, base, delta };
}
/** `mac · standing`: who moved it, as the board names them. */
export const adjustWho = (a: Pick<CapAdjust, "by">) => [a.by.label, a.by.main].filter(Boolean).join(" · ");
