import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { carsDir } from "../train/board.ts";
import { type ArchivedTrain, archiveDir, archiveOff, archivePath, archiveProject, departurePath, folderText, indexPath, leavingDir, liveFolder, noticeFile, offMarker, readArchived, readText, restoreTrain, stayLive, there } from "../train/archive.ts";
import { compareCodes, isCode, isName } from "../train/spec.ts";
import { lockArchive } from "./archivelock.ts";
import { slotOf } from "./record.ts";
import { archivedOpens } from "./towerstore.ts";

// `cli.mjs train archive` (docs/specs/2026-12-23-train-archive.md): how many finished trains the archive holds, and its switch. `--off` is the way back to a version before the archive: no server on this state folder moves a train any more, and
// every archived train goes back to the live folder whole. Exit codes: 0 done, 1 when a train could not be put back (it stays in the archive, named) or a server stayed at work on the archive (nothing is put back).

interface Io { stateDir: string; env: NodeJS.ProcessEnv; out(text: string): void; now?: () => number; /** How long `--off` waits for a move under way in a running server. */ waitMs?: number }
const WAIT_MS = 30_000;
const list = (dir: string, dirs: boolean): string[] => { try { return readdirSync(dir, { withFileTypes: true }).filter((e) => (dirs ? e.isDirectory() : e.isFile())).map((e) => e.name).sort(); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; } };

/** The archived trains by project. A train an unfinished move left on its way out is one of them once its archive file is there. */
export function archivedCodes(stateDir: string): { project: string; codes: string[] }[] {
	return list(archiveDir(stateDir), true).filter(isName).map((project) => ({ project, codes: list(archiveProject(stateDir, project), false).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).filter(isCode) })).filter((p) => p.codes.length);
}

/** What of an archived train is not in the live folder now, if anything. A car file that is there and says something newer keeps its own notice, or none (`restoreTrain`). */
function lacking(stateDir: string, train: ArchivedTrain): string | undefined {
	const { project, code } = train, live = folderText(liveFolder(stateDir, project, code)), cars = carsDir(stateDir, project);
	if ("refusal" in live) return `its folder (${live.refusal})`;
	const file = Object.keys(train.files).find((name) => live.files[name] === undefined);
	if (file) return file;
	for (const name of Object.keys(train.cars).filter((n) => !n.endsWith(".notice.json"))) {
		const car = readText(join(cars, name)), notice = noticeFile(name);
		if (!("text" in car)) return name;
		if (car.text === train.cars[name] && train.cars[notice] !== undefined && !there(join(cars, notice))) return notice;
	}
	return train.departure !== undefined && !there(departurePath(stateDir, project, code)) ? "its departure settings" : undefined;
}

/** Puts every archived train back and empties the archive. A train that does not come back whole stays there. The caller holds the archive's lock, so no server moves a train out meanwhile. */
function restoreAll(io: Io): { back: number; failed: { project: string; code: string; error: string }[] } {
	const { stateDir } = io, out = { back: 0, failed: [] as { project: string; code: string; error: string }[] }, trains: ArchivedTrain[] = [];
	const failed = (project: string, code: string, error: unknown) => void out.failed.push({ project, code, error: (error as Error).message.slice(0, 200) });
	// The one that left last first: where two trains carried a car, the life it lived last is the one that comes back, as it was before they left. One that does not read names itself below.
	const leftAt = (project: string, code: string) => { const kept = readArchived(stateDir, project, code); return kept && "train" in kept ? Date.parse(kept.train.archived) : 0; };
	for (const { project, codes } of archivedCodes(stateDir)) for (const { code } of codes.map((code) => ({ code, at: leftAt(project, code) })).sort((a, b) => b.at - a.at || compareCodes(b.code, a.code))) try {
		const train = restoreTrain(stateDir, project, code);
		if (!train) throw new Error("its archive file is gone");
		trains.push(train);
	} catch (error) { failed(project, code, error); }
	// A folder on its way out whose archive file is gone, or does not read.
	for (const project of list(archiveDir(stateDir), true).filter(isName)) for (const code of list(leavingDir(stateDir, project), true).filter(isCode)) {
		if (!there(liveFolder(stateDir, project, code))) out.back++;
		stayLive(stateDir, project, code);
	}
	// The opens before the archive files go: a stop in between leaves both, and the command can run again.
	archivedOpens(slotOf(stateDir, io.env), io.now ?? Date.now).put(...trains.flatMap((t) => (t.open ? [t.open] : [])));
	// A train loses its archive file only when it is seen whole in the live folder right before.
	for (const train of trains) try {
		const lacks = lacking(stateDir, train);
		if (lacks) throw new Error(`${lacks} did not come back; run the command again`);
		rmSync(archivePath(stateDir, train.project, train.code), { force: true });
		out.back++;
	} catch (error) { failed(train.project, train.code, error); }
	for (const project of list(archiveDir(stateDir), true).filter(isName)) if (!out.failed.some((f) => f.project === project)) rmSync(indexPath(stateDir, project), { force: true });
	return out;
}

export async function archiveCommand(flags: Record<string, string | true>, io: Io): Promise<number> {
	const { stateDir } = io, say = (result: Record<string, unknown>, text: string) => io.out(flags.json === true ? `${JSON.stringify(result)}\n` : `${text}\n`);
	if (flags.on === true) (lstatSync(offMarker(stateDir), { throwIfNoEntry: false }) && rmSync(offMarker(stateDir)));
	if (flags.off === true) {
		mkdirSync(archiveDir(stateDir), { recursive: true, mode: 0o700 });
		if (!archiveOff(stateDir)) writeFileSync(offMarker(stateDir), "", { mode: 0o600 });
		// A running server sees the switch before its next train. The one it is moving is waited for.
		const lock = await lockArchive(stateDir, io.waitMs ?? WAIT_MS);
		if (!lock.ok) {
			const busy = `the archive is in use${lock.holder ? ` by process ${lock.holder.pid}` : ""}`;
			return say({ on: false, back: 0, failed: [], busy }, `archiving is off, but ${busy}, so no train was put back; run the command again`), 1;
		}
		try {
			const { back, failed } = restoreAll(io);
			say({ on: false, back, failed }, [`archiving is off; ${back} finished train${back === 1 ? "" : "s"} put back into the live folder`, ...failed.map((f) => `not put back: ${f.project} ${f.code}: ${f.error}`)].join("\n"));
			return failed.length ? 1 : 0;
		} finally { lock.release(); }
	}
	const projects = archivedCodes(stateDir).map((p) => ({ project: p.project, trains: p.codes.length })), on = !archiveOff(stateDir), total = projects.reduce((n, p) => n + p.trains, 0);
	say({ on, trains: total, projects }, [`archiving is ${on ? "on" : "off"}; ${total} finished train${total === 1 ? "" : "s"} in ${join(stateDir, "trainarchive")}`, ...projects.map((p) => `  ${p.project}: ${p.trains}`)].join("\n"));
	return 0;
}
