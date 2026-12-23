import { readdirSync } from "node:fs";
import { join } from "node:path";
import { archivedCar, archiveDir, archiveIndex, readArchived } from "../train/archive.ts";
import { trainboardDir } from "../train/board.ts";
import { carFileName, type CarFile, endOf } from "../train/cars.ts";
import { isName } from "../train/spec.ts";
import { carsFolderOk, readCar } from "../trainboard.ts";

// Where a car is, for work that waits on it or rides in it (docs/specs/2026-12-23-car-settle.md): the car book answers for what it holds (carbook.ts `fate`), and these files for a car that has left it or that a start did not take back.

/** Still riding, home with the reason and where its work is, or landed; undefined when nothing says. */
export type Fate = "rides" | "landed" | { back: string } | undefined;
/** One head may ride for several apps: a car that rides speaks first, then one that came back. `unread`: its end is known to be, and not which. */
export function fateOf(cars: readonly { file: CarFile; unread?: boolean }[]): Fate {
	const ends = cars.map(({ file, unread }) => ({ file, end: unread ? undefined : endOf(file), rides: !unread && !endOf(file) })), back = ends.find(({ end }) => end && end.state !== "landed");
	if (ends.some((e) => e.rides)) return "rides";
	if (back) return { back: `${back.end!.state}: ${String(back.end!.reason)} (branch ${back.file.car.branch}, head ${back.file.car.head.slice(0, 12)})` };
	return ends.length && ends.every(({ end }) => end) ? "landed" : undefined;
}

const names = (dir: string): string[] => { try { return readdirSync(dir).filter(isName); } catch { return []; } };
/** The cars of a `car:` link as the files keep them, live or archived: of each app its landing, else its newest life. */
export function carsOnDisk(stateDir: string, link: string): CarFile[] {
	const head = link.slice(4), found = new Map<string, CarFile>();
	const add = (file: CarFile | undefined) => {
		if (!file?.car.head.startsWith(head)) return;
		const key = `${file.project}/${file.app}/${file.car.head}`, had = found.get(key), last = (f: CarFile) => Date.parse(f.states.at(-1)!.at);
		if (!had || (endOf(had)?.state !== "landed" && (endOf(file)?.state === "landed" || last(file) >= last(had)))) found.set(key, file);
	};
	for (const project of names(archiveDir(stateDir))) for (const line of archiveIndex(stateDir, project).lines.values()) for (const car of line.cars) {
		if (!car.head.startsWith(head)) continue;
		const kept = readArchived(stateDir, project, line.code);
		if (kept && "train" in kept) add(archivedCar(kept.train, carFileName(line.app, car.head))?.file);
	}
	const root = trainboardDir(stateDir);
	for (const project of names(root)) if (carsFolderOk(stateDir, project)) {
		// `<app>-<first 12 hex of the head>.json`: only the files of this link are read.
		for (const name of names(join(root, project, "cars"))) if ((/-([a-f\d]{12})\.json$/.exec(name)?.[1] ?? "").startsWith(head.slice(0, 12))) { const read = readCar(stateDir, project, name); if (read.ok) add(read.file); }
	}
	return [...found.values()];
}
/** Of one head only: a link two heads share says nothing. */
export function diskFate(stateDir: string, link: string): Fate {
	const cars = carsOnDisk(stateDir, link);
	return new Set(cars.map((c) => c.car.head)).size === 1 ? fateOf(cars.map((file) => ({ file }))) : undefined;
}
