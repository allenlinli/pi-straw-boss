import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonical } from "./history.ts";

// The GUI server and pi are different processes. A mark belongs to the draft, not a string or a period of time. Its empty file survives a reload that keeps the editor.
const root = () => join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "straw-boss");
const folder = (state: string | undefined, target: string) => join(state ?? root(), "draft-taint", createHash("sha256").update(target.startsWith("pane:") ? target : canonical(target)!).digest("hex"));
function marks(dir: string) {
	try { return readdirSync(dir).map((name) => join(dir, name)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
}
function retire(seen: string[]) {
	for (const file of seen) try { unlinkSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
}
/** Publish before every write. Coalesce the marks present *before* this write so a long-lived draft needs no per-keystroke log. Readers can retire only marks they actually observed, never a later write's mark. */
export function taintDraft(state: string | undefined, target: string) {
	const dir = folder(state, target);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const old = marks(dir);
	writeFileSync(join(dir, randomUUID()), "", { flag: "wx", mode: 0o600 });
	retire(old);
}
/** Each read takes a snapshot. Its receipt clears that snapshot when the editor is observed empty; absent receipt means this draft was clean. */
export function draftReader(state: string, targets: (string | undefined)[]) {
	const dirs = targets.flatMap((t) => t ? [folder(state, t)] : []);
	return () => { const seen = dirs.flatMap(marks); return seen.length ? () => retire(seen) : undefined; };
}
