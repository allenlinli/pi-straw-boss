import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const directory = (pool: string) => join(pool, "boss-notices");

/** The server owns _sent.json. Each boss session instead claims an empty file per item, without waiting for a lock. */
export function takeBossNotices(pool: string, ids: readonly string[]): string[] {
	const dir = directory(pool), taken: string[] = [];
	try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { return taken; }
	for (const id of ids) {
		try {
			writeFileSync(join(dir, id), "", { flag: "wx", mode: 0o600 });
			taken.push(id);
		} catch { /* Already shown, or not writable: leave the list intact and retry unmarked items next time. */ }
	}
	return taken;
}

export function forgetBossNotice(pool: string, id: string): void {
	try { unlinkSync(join(directory(pool), id)); } catch { /* Most swept items never had a receipt. */ }
}
