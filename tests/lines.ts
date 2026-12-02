import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BoardText, Count } from "../src/board.ts";
import type { Plan } from "../src/boardplan.ts";
import { capDir, type MainCap, writeCap } from "../src/capacity.ts";

// A main's board line as its own session keeps it since phase B of the work pool (docs/specs/2026-12-02-todo-pool.md §8, B1): in its capacity file, beside the board folder that is no longer written.
// Tests that set a main's line write it here (into the file the main already has, else a file with no work); the readers (src/boardline.ts) take it from there.

export function writeLine(boardDir: string, session: string, text: BoardText, at: number, { src: _src, ...meta }: { src?: string; count?: Count; who?: string; plan?: Plan } = {}): void {
	const dir = capDir(boardDir);
	let had: MainCap | undefined;
	try { had = JSON.parse(readFileSync(join(dir, `${session}.json`), "utf8")) as MainCap; } catch { /* none yet */ }
	writeCap(dir, { ...(had ?? { v: 1, session, doing: [], ready: [], open: 0 }), updated: at, line: { at, now: text.now, items: text.items, ...meta } });
}
/** `writeLine` with the line's own text as the main's name (`who`): what allies get of it, since a line leaves as its name and count only. */
export const writeNamedLine = (boardDir: string, session: string, text: BoardText, at: number): void => writeLine(boardDir, session, text, at, { who: text.now.slice(0, 40) });
