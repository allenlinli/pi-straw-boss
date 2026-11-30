import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonical } from "./history.ts";

// The GUI server and the pi extension run in different processes. Publish each send before Herdr can touch the editor; a failed write must not send. Independent files keep concurrent sends from replacing one another.
const root = () => join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "straw-boss");
const folder = (dir: string | undefined, target: string) => join(dir ?? root(), "input-pending", createHash("sha256").update(target.startsWith("pane:") ? target : canonical(target)!).digest("hex"));
const lifetime = 60_000; // Herdr's send timeout is 15 s. Check at the key, before any compaction delay.
function live(dir: string, now: number) {
	let names: string[];
	try { names = readdirSync(dir); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
	return names.filter((name) => {
		if (!name.endsWith(".json")) return false;
		if (Number(name.split("-", 1)[0]) > now) return true;
		try { unlinkSync(join(dir, name)); } catch { /* another reader expired it */ }
		return false;
	});
}
export function markInjected(state: string | undefined, target: string, text: string | null, now = Date.now()) {
	const dir = folder(state, target), id = `${now + lifetime}-${randomUUID()}`, temp = join(dir, `${id}.tmp`);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	live(dir, now);
	writeFileSync(temp, JSON.stringify(text?.trim() ?? null), { flag: "wx", mode: 0o600 });
	const file = join(dir, `${id}.json`);
	renameSync(temp, file);
	setTimeout(() => { try { unlinkSync(file); } catch { /* expired already */ } }, lifetime).unref();
}
/** Keep the mark for its lifetime: an identical local submission racing the Herdr write cannot consume the mark meant for the latter. A composer paste can join an existing draft. A pad submit (null) need not know its text. */
export function wasInjected(state: string, targets: (string | undefined)[], draft: string, now = Date.now()): boolean {
	return targets.some((target) => {
		if (!target) return false;
		const dir = folder(state, target);
		return live(dir, now).some((name) => {
			const text: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
			return typeof text !== "string" || draft.includes(text);
		});
	});
}
