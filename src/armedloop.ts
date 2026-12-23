import { readFileSync } from "node:fs";
import { join } from "node:path";
import { safeSession } from "./board.ts";

/** pi-loop-monitor persists loops-<pi-session-id>.json. No mutating store import; consume only the active flag and expiry. */
export function armedLoop(dir: string, session: string, now: number): boolean {
	if (!safeSession(session)) return false;
	try {
		const { loops } = JSON.parse(readFileSync(join(dir, `loops-${session}.json`), "utf8"));
		return Array.isArray(loops) && loops.some((l) => l?.status === "active" && typeof l.expiresAt === "number" && l.expiresAt > now);
	} catch { return false; }
}
