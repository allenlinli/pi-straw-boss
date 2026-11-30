import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonical } from "./history.ts";

const root = () => join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "straw-boss");
const folder = (state: string | undefined, target: string) => join(state ?? root(), "draft-taint", createHash("sha256").update(target.startsWith("pane:") ? target : canonical(target)!).digest("hex"));
function marks(dir: string) {
	try { return readdirSync(dir).map((name) => join(dir, name)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
}
function retire(seen: string[]) {
	for (const file of seen) try { unlinkSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
}
const flying = (file: string) => file.endsWith(".inflight"), unknown = (file: string) => file.endsWith(".unknown");
const QUIET = 60_000;
/** One file per live call: overlapping writers (even in different processes) increment without racing a shared counter. Only that call's finally can decrement it; an unfinished call never expires. */
export async function writeDraft<T>(state: string | undefined, target: string, write: () => T | Promise<T>, confirmed: (result: T) => boolean = () => true): Promise<T> {
	const dir = folder(state, target), id = join(dir, randomUUID()), flight = `${id}.inflight`;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const old = marks(dir).filter((file) => !flying(file));
	writeFileSync(flight, "", { flag: "wx", mode: 0o600 });
	let ok = false;
	try { const result = await write(); ok = confirmed(result); return result; }
	finally {
		renameSync(flight, `${id}.${Date.now()}.${ok ? "applied" : "unknown"}`); // a client timeout does not cancel a Herdr write
		retire(old.filter((file) => !ok || !unknown(file))); // a later success must not downgrade any unknown outcome
	}
}
/** A pre-resolution observation gets no receipt. A post-resolution receipt names only the applied generations it actually observed, so it cannot retire a newer write. */
export function draftReader(state: string, targets: (string | undefined)[]) {
	const dirs = targets.flatMap((t) => t ? [folder(state, t)] : []);
	const current = () => dirs.flatMap(marks);
	return () => {
		const seen = current();
		if (seen.some(flying)) return "inflight" as const;
		if (seen.some(unknown)) {
			const settled = Math.max(...seen.map((f) => Number(/\.(\d+)\.(?:unknown|applied)$/.exec(f)?.[1] ?? (unknown(f) ? Infinity : 0))));
			if (Date.now() - settled < QUIET) return "unknown" as const;
			// Only a manual clear may use this receipt. Check the generations again after the key: a new or overlapping send restarts the quiet interval.
			return { manualClear() { const now = current(); if (now.length === seen.length && now.every((f) => seen.includes(f))) retire(seen); } };
		}
		return seen.length ? () => retire(seen) : undefined;
	};
}
