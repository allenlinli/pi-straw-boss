import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Slot } from "./record.ts";
import { ensureDir, towerDir, writeDurable } from "./towerstore.ts";

/** A workspace's wait-delivery queue. The wait router serializes changes; a failed read never overwrites the file. */
export function waitQueue<T>(slot: Slot, name: string) {
	const file = (ws: string) => join(towerDir(slot, ws), name);
	return {
		read(ws: string): T[] {
			try { return JSON.parse(readFileSync(file(ws), "utf8")) as T[]; }
			catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
		},
		write(ws: string, rows: T[]) { ensureDir(towerDir(slot, ws)); writeDurable(file(ws), rows); },
	};
}
