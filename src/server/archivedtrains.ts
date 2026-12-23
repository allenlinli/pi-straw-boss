import { type ArchivedTrain, archivedCar, archivedRead, archiveIndex, type ArchiveLine, readArchived } from "../train/archive.ts";
import type { BoardRead } from "../train/board.ts";
import type { CarFile, NoticeRecord } from "../train/cars.ts";
import { carFileName } from "../train/cars.ts";
import { compareCodes, isObject, SHA_RE } from "../train/spec.ts";
import { type GateFile, gateOf } from "./traingate.ts";

// The finished trains the page still lists (docs/specs/2026-12-23-train-archive.md): the newest of the archive, each read once and then kept in memory, so a reading of the net opens no file of a finished train. The index says which they are and when one
// changed; looking at it is one stat.

export interface KeptTrain {
	project: string; code: string; read: BoardRead;
	/** Its car as the archive holds it, by app and head. */
	car(app: string, head: string): { file: CarFile; notice?: NoticeRecord } | undefined;
	/** The gate file of a step. */
	gate(step: number): GateFile | undefined;
	/** Its copies of the cars' evidence (`car-<n>.json`), parsed. */
	evidence: unknown[];
}
const MAX_EVIDENCE_COPIES = 32, MAX_EVIDENCE_BYTES = 32 * 1024;
const held = new Map<string, { lines: ReadonlyMap<string, ArchiveLine>; newest: ArchiveLine[]; trains: Map<string, { line: string; train: KeptTrain }> }>();
const json = (text: string | undefined): unknown => { try { return text === undefined ? undefined : JSON.parse(text); } catch { return undefined; } };

/** What the page needs of one archived train; the rest of its files is not kept in memory. */
export function keptTrain(stateDir: string, train: ArchivedTrain): KeptTrain {
	const read = archivedRead(stateDir, train), cars = new Map<string, ReturnType<typeof archivedCar>>(), gates = new Map<number, GateFile>();
	for (const name of Object.keys(train.cars)) if (!name.endsWith(".notice.json")) cars.set(name, archivedCar(train, name));
	if (read.ok) for (const step of read.board.steps) if (step.status === "in_progress") { const gate = gateOf(json(train.files[`gate-${step.id}.json`])); if (gate) gates.set(step.id, gate); }
	const evidence = Object.keys(train.files).filter((n) => /^car-\d{1,3}\.json$/.test(n)).sort().slice(0, MAX_EVIDENCE_COPIES).flatMap((n) => {
		const value = train.files[n]!.length <= MAX_EVIDENCE_BYTES ? json(train.files[n]) : undefined;
		// Only the words a page shows: whose car it is and what the boss said of each kind.
		return isObject(value) && isObject(value.car) && SHA_RE.test(String(value.car.head)) && Array.isArray(value.accepted) ? [{ car: { head: value.car.head }, accepted: value.accepted.slice(0, 8).filter(isObject).map((e) => ({ kind: e.kind, nod: e.nod })) }] : [];
	});
	return {
		project: train.project, code: train.code, read, evidence, gate: (step) => gates.get(step),
		car(app, head) { let name: string; try { name = carFileName(app, head); } catch { return undefined; } const car = cars.get(name); return car?.file.car.head === head ? car : undefined; },
	};
}

/**
 * The newest `max` finished trains of these projects by code, and whether there are more: those still in the live folder (`ended`, returned as `waiting`) and those of the archive that are not live (`trains`). The two are cut together, so a train keeps its place
 * on the page while it is moved, and the first move of a full folder, which takes minutes, hides none. `left` says of any code whether it is in the archive and not live.
 */
export function recentTrains(stateDir: string, projects: readonly string[], live: ReadonlySet<string>, ended: readonly BoardRead[], max: number): { waiting: BoardRead[]; trains: KeptTrain[]; more: boolean; left(project: string, code: string): boolean } {
	const lines = projects.flatMap((project) => {
		const id = `${stateDir}\0${project}`, index = archiveIndex(stateDir, project);
		if (!index.lines.size) { held.delete(id); return []; }
		let mine = held.get(id);
		if (mine?.lines !== index.lines) held.set(id, mine = { lines: index.lines, newest: [...index.lines.values()].sort((a, b) => compareCodes(b.code, a.code)), trains: mine?.trains ?? new Map() });
		// One more than can be shown, so a cut is seen.
		return mine.newest.slice(0, max + live.size + 1).filter((line) => !live.has(`${project}/${line.code}`)).map((line) => ({ project, code: line.code, line }));
	});
	const finished: { project: string; code: string; line?: ArchiveLine; read?: BoardRead }[] = [...lines, ...ended.map((read) => ({ project: read.project, code: read.code, read }))];
	const waiting: BoardRead[] = [], trains: KeptTrain[] = [], used = new Set<string>();
	let more = false;
	for (const { project, line, read } of finished.sort((a, b) => compareCodes(b.code, a.code) || (a.project < b.project ? 1 : -1))) {
		if (waiting.length + trains.length >= max) { more = true; break; }
		if (read) waiting.push(read);
		if (!line) continue;
		const memory = held.get(`${stateDir}\0${project}`)!.trains, key = JSON.stringify(line);
		let one = memory.get(line.code);
		if (one?.line !== key) {
			const kept = readArchived(stateDir, project, line.code);
			if (!kept) continue; // the line outlived its file: the daily sweep drops it
			one = { line: key, train: "train" in kept ? keptTrain(stateDir, kept.train) : { project, code: line.code, read: { project, code: line.code, file: "", ok: false, reason: `its archive cannot be read (${kept.refusal})` }, car: () => undefined, gate: () => undefined, evidence: [] } };
			memory.set(line.code, one);
		}
		used.add(`${project}/${line.code}`);
		trains.push(one.train);
	}
	for (const project of projects) for (const code of held.get(`${stateDir}\0${project}`)?.trains.keys() ?? []) if (!used.has(`${project}/${code}`)) held.get(`${stateDir}\0${project}`)!.trains.delete(code);
	return { waiting, trains, more, left: (project, code) => !live.has(`${project}/${code}`) && held.get(`${stateDir}\0${project}`)?.lines.has(code) === true };
}
