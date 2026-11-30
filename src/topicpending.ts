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
const flying = (file: string) => file.endsWith(".inflight");
/** One file per live call: overlapping writers (even in different processes) increment without racing a shared counter. Only that call's finally can decrement it; an unfinished call never expires. */
export async function writeDraft<T>(state: string | undefined, target: string, write: () => T | Promise<T>): Promise<T> {
	const dir = folder(state, target), id = join(dir, randomUUID()), flight = `${id}.inflight`;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const old = marks(dir).filter((file) => !flying(file));
	writeFileSync(flight, "", { flag: "wx", mode: 0o600 });
	try { return await write(); }
	finally {
		renameSync(flight, `${id}.applied`); // no clean window, even on error or unknown delivery
		retire(old); // coalesce only older applied marks: never remove a sibling call or its eventual receipt
	}
}
/** A pre-resolution observation gets no receipt. A post-resolution receipt names only the applied generations it actually observed, so it cannot retire a newer write. */
export function draftReader(state: string, targets: (string | undefined)[]) {
	const dirs = targets.flatMap((t) => t ? [folder(state, t)] : []);
	return () => {
		const seen = dirs.flatMap(marks);
		return seen.some(flying) ? "inflight" as const : seen.length ? () => retire(seen) : undefined;
	};
}
