import { readdirSync } from "node:fs";
import { join } from "node:path";
import { archivedCar, archiveDir, archiveIndex, readArchived } from "../train/archive.ts";
import { trainboardDir } from "../train/board.ts";
import { carFileName, type CarFile, endOf, type StateEntry } from "../train/cars.ts";
import { isName, shortCode } from "../train/spec.ts";
import { carsFolderOk, readCar } from "../trainboard.ts";
import { iso } from "./phrase.ts";
import { waitResolver } from "./waitresolve.ts";

/** What a landing says in one line. */
export const landedLine = (entry: StateEntry) => `landed ${typeof entry.version === "string" ? entry.version : "without a new release"} @ ${String(entry.commit).slice(0, 9)}`;
export interface LinkEnd { line: string; at: string }

const names = (dir: string): string[] => { try { return readdirSync(dir).filter(isName); } catch { return []; } };
/** The car of a `car:` link that landed and left the car book since: its file, else its copy in the archive. One that came back, or two that share the link, end nothing. */
function landedCar(stateDir: string, link: string): LinkEnd | undefined {
	const head = link.slice(4), found = new Map<string, StateEntry | undefined>();
	const add = (file: CarFile | undefined) => { if (file?.car.head.startsWith(head)) found.set(file.car.head, endOf(file)); };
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
	const [end] = found.values();
	return found.size === 1 && end?.state === "landed" ? { line: landedLine(end), at: end.at } : undefined;
}

/** How the car or train of a link ended, once it has, for the sessions that wait on it (cartodos.ts); a car still in the book is not asked about here. Each link is looked up at most once a minute. */
export function linkEnds(stateDir: string, cars: () => readonly CarFile[], now: () => number): (link: string) => Promise<LinkEnd | undefined> {
	const known = new Map<string, { at: number; end?: LinkEnd }>();
	// A train with no landing has ended once it is in the archive: nothing it carried will land.
	const archived = (code: string) => names(archiveDir(stateDir)).some((p) => archiveIndex(stateDir, p).lines.has(code));
	const train = async (link: string): Promise<LinkEnd | undefined> => {
		const code = link.slice(6), { state } = await waitResolver(stateDir, [], [], cars())(link), none = state === "open" && archived(code);
		// A train does not come back, so when exactly it ended orders nothing.
		return state === "landed" || none ? { line: `train ${shortCode(code)} ended${none ? " and landed nothing, so check what waited for it" : ""}`, at: iso(now()) } : undefined;
	};
	return async (link) => {
		const had = known.get(link);
		if (had && (had.end || now() - had.at < 60_000)) return had.end;
		const end = link.startsWith("car:") ? landedCar(stateDir, link) : await train(link);
		if (known.size >= 1000) known.clear();
		known.set(link, { at: now(), ...(end && { end }) });
		return end;
	};
}
