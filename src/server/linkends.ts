import { readdirSync } from "node:fs";
import { archiveDir, archiveIndex } from "../train/archive.ts";
import { type CarFile, endOf, type StateEntry } from "../train/cars.ts";
import { isName, shortCode } from "../train/spec.ts";
import { carsOnDisk } from "./carfate.ts";
import { iso } from "./phrase.ts";
import { waitResolver } from "./waitresolve.ts";

/** What a landing says in one line. */
export const landedLine = (entry: StateEntry) => `landed ${typeof entry.version === "string" ? entry.version : "without a new release"} @ ${String(entry.commit).slice(0, 9)}`;
export interface LinkEnd { line: string; at: string }

const names = (dir: string): string[] => { try { return readdirSync(dir).filter(isName); } catch { return []; } };
/** The car of a `car:` link that landed and left the car book since. One that came back, or two that share the link, end nothing. */
function landedCar(stateDir: string, link: string): LinkEnd | undefined {
	const ends = carsOnDisk(stateDir, link).map((file) => ({ head: file.car.head, end: endOf(file) })), [first] = ends;
	return first && ends.every(({ head, end }) => head === first.head && end?.state === "landed") ? { line: landedLine(first.end!), at: first.end!.at } : undefined;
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
