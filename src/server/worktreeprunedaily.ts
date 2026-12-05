import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { type ScanDeps, scanWorktrees, worktreeRoot } from "./worktreeprune.ts";
import { type PruneStart, startPrune } from "./stateprune.ts";
import { writeDurable } from "./towerstore.ts";
import type { Slot } from "./record.ts";

// The worktree folder is shared by Herdr instances. Like stateprune's shared role records,
// a primary snapshot alone cannot prove inactivity on a machine with another known slot.
export function worktreeScope(slot: Slot) {
	const dir = join(slot.stateDir, "servers");
	if (!slot.primary || (lstatSync(dir, { throwIfNoEntry: false }) && readdirSync(dir).some(n => /^[a-f0-9]{16}$/.test(n)))) throw new Error("worktrees shared with a secondary Herdr; live pane coverage is incomplete");
}
const dateKey = (d: Date) => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
function mode(dir: string): "report" | "apply" | "off" {
	let cfg;
	try { cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")); }
	catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return "report"; throw err; }
	const v = cfg?.worktrees?.prune;
	if (v === undefined) return "report";
	if (v !== "off" && v !== "report" && v !== "apply") throw new Error("worktrees.prune must be report, apply or off");
	return v;
}
export async function dailyPrune(d: ScanDeps & { stateDir: string }) {
	const m = mode(d.stateDir); if (m === "off" || d.skip?.()) return;
	const dir = join(d.stateDir, "worktrees"), today = new Date(d.now()), file = join(dir, `${dateKey(today)}.json`);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!lstatSync(dir).isDirectory()) throw new Error("worktree report folder is not a directory");
	if (lstatSync(file, { throwIfNoEntry: false })) return; // even after a restart or a local clock change
	const report = await scanWorktrees(d, m === "apply");
	writeDurable(file, report);
	const cutoff = new Date(today); cutoff.setDate(cutoff.getDate() - 13);
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		if (e.isFile() && /^\d{4}-\d\d-\d\d\.json$/.test(e.name) && e.name.slice(0, 10) < dateKey(cutoff)) unlinkSync(join(dir, e.name));
	}
	return report;
}
function schedule(o: PruneStart) {
	let stopped = false, timer: NodeJS.Timeout;
	const skip = () => stopped || !!o.skip?.() || !!o.recovering?.();
	const arm = () => {
		const now = o.now(), next = new Date(now); next.setHours(6, 30, 0, 0); if (+next <= now) next.setDate(next.getDate() + 1);
		timer = setTimeout(async () => {
			try {
				const r = await dailyPrune({ ...o, skip, root: worktreeRoot(o.env), stateDir: o.slot.stateDir, panes: async () => { worktreeScope(o.slot); return o.panes(); } });
				if (r) o.log("worktree-prune", { mode: r.apply ? "apply" : "report", candidates: r.candidates.length, skipped: r.skipped.length, removed: r.removed.length, failures: r.failures.length, problems: r.problems.length });
			} catch (err) { o.log("worktree-prune", { error: (err as Error).message }); }
			finally { if (!stopped) arm(); }
		}, +next - now).unref();
	};
	arm(); return () => { stopped = true; clearTimeout(timer); };
}
/** State uses its existing cadence; worktrees use a separate local-time timer in the primary server only. */
export function startPrunes(o: PruneStart) {
	const state = startPrune(o), stopWorktrees = o.slot.primary ? schedule(o) : undefined;
	return { ...state, stop() { stopWorktrees?.(); state.stop(); } };
}
