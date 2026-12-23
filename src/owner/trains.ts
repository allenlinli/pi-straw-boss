import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { clean } from "../boardtext.ts";
import { archiveIndex } from "../train/archive.ts";
import { type Live, sameTicket } from "../owner.ts";
import { type Board, type BoardEnd, factsOf, MAX_BOARD_BYTES, MAX_END_BYTES, trainboardDir, validateBoard, validateEnd, validateYard, type Yard } from "../train/board.ts";
import { compareCodes, isCode, isName } from "../train/spec.ts";
import type { RideHit } from "./rides.ts";

/** The train readers' sizes and validators, but asynchronous so a slow file cannot block the server or the lookup's deadline. */
async function read<T>(path: string, validate: (value: unknown) => string[], incomplete: () => void, max = MAX_BOARD_BYTES): Promise<T | undefined> {
	try {
		if (constants.O_NOFOLLOW === undefined && !(await lstat(path)).isFile()) return void incomplete();
		const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.size > max) return void incomplete();
			const buffer = Buffer.allocUnsafe(max + 1);
			let n = 0;
			while (n <= max) {
				const { bytesRead } = await file.read(buffer, n, buffer.length - n, n);
				if (!bytesRead) break;
				n += bytesRead;
			}
			if (n > max) return void incomplete();
			const value: unknown = JSON.parse(buffer.toString("utf8", 0, n));
			if (validate(value).length) return void incomplete();
			return value as T;
		} finally { await file.close(); }
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") incomplete();
	}
}

async function folders(dir: string, keep: (name: string) => boolean): Promise<string[]> {
	try { return (await readdir(dir, { withFileTypes: true })).filter(d => d.isDirectory() && keep(d.name)).map(d => d.name).sort(); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

/** Each row describes one source's observation. A yard records the result of opening a session, not the fate of the ride. */
export async function trainHits(d: { stateDir: string; now: number; live?: ReadonlyMap<string, Live> }, key: string, cap: number, cut: () => void): Promise<RideHit[]> {
	const dir = trainboardDir(d.stateDir), out: RideHit[] = [], projects = await folders(dir, isName);
	const all = (await Promise.all(projects.map(async project => (await folders(join(dir, project), isCode)).map(code => ({ project, code }))))).flat().sort((a, b) => compareCodes(b.code, a.code));
	if (all.length > cap) cut();
	const matches = (c: { tickets: string[] }) => c.tickets.some(t => sameTicket(t, key));
	for (const project of projects) {
		const yard = await read<Yard>(join(dir, project, "yard.json"), validateYard, cut);
		if (!yard) continue;
		if (yard.project !== project) { cut(); continue; }
		for (const { code, app, status, cars } of yard.trains) for (const { head } of cars.filter(matches)) {
			const relation = status === "forming" || status === "departing" ? "waiting" : "done";
			out.push({ project, kind: "integrator", relation, match: "ticket", session: yard.writer.session, train: code, app, head, state: status, at: Date.parse(yard.updated), evidence: [{ source: "yard", status }] });
		}
	}
	for (const { project, code } of all.slice(0, cap)) {
		const folder = join(dir, project, code), file = join(folder, "board.json"), board = await read<Board>(file, validateBoard, cut);
		if (!board || board.project !== project || board.code !== code) { cut(); continue; }
		let badEnd = false;
		const end = await read<BoardEnd>(join(folder, "end.json"), validateEnd, () => { badEnd = true; cut(); }, MAX_END_BYTES);
		const { state, ended } = factsOf({ ok: true, project, code, file, board, end }, { now: d.now, alive: w => d.live?.has(w.session) ?? false });
		const base = { project, kind: "train" as const, match: "ticket" as const, session: board.writer.session, train: code, app: board.app };
		for (const { head } of board.cars.filter(matches)) {
			const relation = ended === "landed" ? "landed" : state === "ended" ? "done" : badEnd || state !== "live" ? "unknown" : "riding";
			out.push({ ...base, relation, state: badEnd && !ended ? "unreadable end" : state, head, at: Date.parse(board.updated), evidence: [{ source: "trainboard", round: board.round, ...(ended ? { ended } : {}) }] });
		}
		for (const r of board.removed ?? []) if (sameTicket(r.ticket, key)) out.push({ ...base, relation: "dropped", ...(r.head ? { head: r.head } : {}), evidence: [{ source: "trainboard", why: clean(r.why, 120) }] });
	}
	// The finished trains that left the live folder, from the one file that lists them; the live folder wins.
	const live = new Set(all.map(({ project, code }) => `${project}/${code}`));
	for (const project of projects) {
		const { lines, problem } = archiveIndex(d.stateDir, project);
		if (problem) cut();
		for (const line of lines.values()) {
			if (live.has(`${project}/${line.code}`)) continue;
			const base = { project, kind: "train" as const, match: "ticket" as const, session: line.session, train: line.code, app: line.app };
			for (const { head } of line.cars.filter(matches)) out.push({ ...base, relation: line.outcome === "landed" ? "landed" : "done", state: "ended", head, at: Date.parse(line.updated), evidence: [{ source: "trainboard", round: line.round, ...(line.outcome ? { ended: line.outcome } : {}) }] });
			for (const r of line.removed ?? []) if (sameTicket(r.ticket, key)) out.push({ ...base, relation: "dropped", ...(r.head ? { head: r.head } : {}), evidence: [{ source: "trainboard", why: clean(r.why, 120) }] });
		}
	}
	return out;
}
