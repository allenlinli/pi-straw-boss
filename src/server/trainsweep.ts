import { lstatSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { headsOf } from "../train/archive.ts";
import { type Board, type BoardRead, carsDir, expired, KEEP_MS, readTrainboards, readYard, trainboardDir, type Writer, yardPath } from "../train/board.ts";
import { carFileName } from "../train/cars.ts";
import { departureFile, staleDepartures } from "../train/departure.ts";
import { isName } from "../train/spec.ts";
import { carsFolderOk } from "../trainboard.ts";
import { sweepArchive, sweepCars } from "./archivesweep.ts";
import { writerAlive } from "./traingate.ts";
import { type LedgerIndexes, ledgerOf } from "./trainledger.ts";

export interface SweepDeps {
	stateDir: string;
	now?: () => number;
	alive?: (writer: Writer, board: Board) => boolean;
	dryRun?: boolean;
	/** The car files the server's book names now, as `<project>/<file name>`; its saved copies are read besides (archivesweep.ts). */
	named?: () => Iterable<string>;
}
export interface Sweep {
	removed: { project: string; code: string; cars: number }[];
	/** Trains gone from the archive, and car files gone that nothing carried. */
	archived: { project: string; code: string }[]; orphans: number;
	boards: number;
	files: number;
	ledgerFiles: number;
	problems: string[];
}

const isDir = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
const projectsOf = (root: string): string[] => { try { return readdirSync(root).filter(isName); } catch { return []; } };
const countFiles = (folder: string): number => readdirSync(folder, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? countFiles(join(folder, e.name)) : 1), 0);

/** What has aged out of the live folder, of the archive of finished trains, and of the car files nothing carries. */
export function sweepTrainboards(d: SweepDeps): Sweep {
	const now = (d.now ?? Date.now)(), indexes: LedgerIndexes = new Map(), at = { stateDir: d.stateDir, now, ...(d.dryRun ? { dryRun: true } : {}) };
	const { trains, ...out } = sweepLive({ ...d, now: () => now }, indexes), kept = sweepArchive(at, indexes);
	out.archived.push(...kept.removed);
	out.boards += kept.trains;
	out.files += kept.files;
	out.ledgerFiles += kept.ledgerFiles;
	out.problems.push(...kept.problems);
	if (trains) {
		const loose = sweepCars({ ...at, ...(d.named ? { named: d.named } : {}) }, trains);
		out.orphans = loose.cars;
		out.files += loose.files;
		out.problems.push(...loose.problems);
	}
	return out;
}
/** Ended train folders and unreferenced per-train ledgers go together. A kept board or yard protects its shared car and notice files. `trains`: the live trains that stay, when the live folder could be listed whole. */
function sweepLive(d: SweepDeps, indexes: LedgerIndexes): Sweep & { trains?: BoardRead[] } {
	const { stateDir } = d, now = (d.now ?? Date.now)(), alive = d.alive ?? ((writer: Writer) => writerAlive(writer));
	const out: Sweep & { trains?: BoardRead[] } = { removed: [], archived: [], orphans: 0, boards: 0, files: 0, ledgerFiles: 0, problems: [] };
	const root = trainboardDir(stateDir), rootStat = lstatSync(root, { throwIfNoEntry: false });
	if (!rootStat) return out;
	if (!rootStat.isDirectory()) throw new Error("trainboard is not a directory");
	const { trains, unlisted } = readTrainboards(stateDir, { max: Number.MAX_SAFE_INTEGER });
	out.boards = trains.length;
	out.problems.push(...unlisted);
	if (unlisted.length) return out;
	const carried = new Set<string>(), unsure = new Set<string>(), gone = new Set<typeof trains[number]>();
	const yards = new Map<string, ReturnType<typeof readYard>>();
	const carKey = (project: string, app: string, head: string) => `${project}/${carFileName(app, head)}`;
	for (const t of trains) {
		if (!t.ok) { unsure.add(t.project); continue; }
		if (t.endProblem) out.problems.push(`${t.project}/${t.code}: ${t.endProblem}`);
		if (t.endProblem || !expired(t.board, { now, alive: alive(t.board.writer, t.board), ...(t.end ? { end: t.end } : {}) })) continue;
		try {
			const yard = yards.get(t.project) ?? readYard(yardPath(stateDir, t.project));
			yards.set(t.project, yard);
			if (!yard.ok && yard.reason !== "cannot read: ENOENT") { unsure.add(t.project); continue; }
			if (yard.ok && yard.yard.trains.some((row) => row.code === t.code && row.app === t.board.app)) continue;
			if (yard.ok) for (const row of yard.yard.trains) for (const car of row.cars) carried.add(carKey(t.project, row.app, car.head));
			const folder = dirname(t.file);
			if (!isDir(dirname(folder)) || !isDir(folder)) continue;
			const ledger = ledgerOf(stateDir, { project: t.project, app: t.board.app, code: t.code }, now, indexes);
			if (ledger === "keep") continue;
			const departure = departureFile(stateDir, t.project, t.code), kept = lstatSync(departure, { throwIfNoEntry: false })?.isFile() ? 1 : 0, files = countFiles(folder) + kept;
			if (ledger.drop) {
				if (!d.dryRun) rmSync(ledger.drop);
				out.ledgerFiles++;
			}
			if (!d.dryRun) (rmSync(folder, { recursive: true }), kept && rmSync(departure, { force: true })); // the settings it departed with go with the train (train/departure.ts)
			out.files += files;
			gone.add(t);
		} catch (error) { out.problems.push(`${t.project}/${t.code}: ${(error as Error).message}`); }
	}
	// The settings of a train that opened and never wrote a board have no folder to go with: they go after the keep time.
	for (const project of projectsOf(root)) out.files += staleDepartures(stateDir, project, now, KEEP_MS, d.dryRun).length;
	for (const t of trains) if (t.ok && !gone.has(t)) for (const head of headsOf(t.board)) carried.add(carKey(t.project, t.board.app, head));
	const handled = new Set<string>();
	for (const t of gone) {
		if (!t.ok) continue;
		let cars = 0;
		if (!unsure.has(t.project) && carsFolderOk(stateDir, t.project)) for (const head of headsOf(t.board)) {
			const key = carKey(t.project, t.board.app, head);
			if (carried.has(key) || handled.has(key)) continue;
			handled.add(key);
			try {
				const car = join(carsDir(stateDir, t.project), carFileName(t.board.app, head));
				for (const path of [car.replace(/\.json$/, ".notice.json"), car]) {
					if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
					if (!d.dryRun) rmSync(path);
					out.files++;
					if (path === car) cars++;
				}
			} catch (error) { out.problems.push(`car of ${t.project}/${t.code}: ${(error as Error).message}`); }
		}
		out.removed.push({ project: t.project, code: t.code, cars });
	}
	out.trains = trains.filter((t) => !gone.has(t));
	return out;
}
