import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { carsDir } from "../train/board.ts";
import { type ArchivedOpen, archiveDir, archiveOff, archivePath, archiveProject, folderText, indexPath, leavingDir, liveFolder, offMarker, restoreTrain, there } from "../train/archive.ts";
import { isCode, isName } from "../train/spec.ts";
import { slotOf } from "./record.ts";
import { archivedOpens } from "./towerstore.ts";

// `cli.mjs train archive` (docs/specs/2026-12-23-train-archive.md): how many finished trains the archive holds, and its switch. `--off` is the way back to a version before the archive: no server on this state folder moves a train any more, and
// every archived train goes back to the live folder whole. Exit codes: 0 done, 1 when a train could not be put back (it stays in the archive, named).

interface Io { stateDir: string; env: NodeJS.ProcessEnv; out(text: string): void; now?: () => number; /** How long `--off` waits for a move under way in a running server. */ waitMs?: number }
const list = (dir: string, dirs: boolean): string[] => { try { return readdirSync(dir, { withFileTypes: true }).filter((e) => (dirs ? e.isDirectory() : e.isFile())).map((e) => e.name).sort(); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; } };

/** The archived trains by project. A train an unfinished move left on its way out is one of them once its archive file is there. */
export function archivedCodes(stateDir: string): { project: string; codes: string[] }[] {
	return list(archiveDir(stateDir), true).filter(isName).map((project) => ({ project, codes: list(archiveProject(stateDir, project), false).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).filter(isCode) })).filter((p) => p.codes.length);
}

/** Puts every archived train back and empties the archive. A train that does not come back whole stays there. */
export function restoreAll(io: Io): { back: number; failed: { project: string; code: string; error: string }[] } {
	const { stateDir } = io, out = { back: 0, failed: [] as { project: string; code: string; error: string }[] }, opens: ArchivedOpen[] = [], done: string[] = [];
	for (const { project, codes } of archivedCodes(stateDir)) for (const code of codes) try {
		const train = restoreTrain(stateDir, project, code);
		if (!train) throw new Error("its archive file is gone");
		const live = folderText(liveFolder(stateDir, project, code));
		if ("refusal" in live || Object.keys(train.files).some((name) => live.files[name] === undefined) || Object.keys(train.cars).some((name) => !there(join(carsDir(stateDir, project), name)))) throw new Error("it did not come back whole; run the command again");
		if (train.open) opens.push(train.open);
		done.push(archivePath(stateDir, project, code));
		out.back++;
	} catch (error) { out.failed.push({ project, code, error: (error as Error).message.slice(0, 200) }); }
	// A folder on its way out whose archive file is gone.
	for (const project of list(archiveDir(stateDir), true).filter(isName)) for (const code of list(leavingDir(stateDir, project), true).filter(isCode)) if (!there(liveFolder(stateDir, project, code))) (renameSync(join(leavingDir(stateDir, project), code), liveFolder(stateDir, project, code)), out.back++);
	// The opens before the archive files go: a stop in between leaves both, and the command can run again.
	archivedOpens(slotOf(stateDir, io.env), io.now ?? Date.now).put(...opens);
	for (const file of done) rmSync(file, { force: true });
	for (const project of list(archiveDir(stateDir), true).filter(isName)) if (!out.failed.some((f) => f.project === project) && !list(leavingDir(stateDir, project), true).length) rmSync(indexPath(stateDir, project), { force: true });
	return out;
}

/** Whether a move is under way: a running server sees the switch before it takes a train out, and finishes the one it has out. */
const moving = (stateDir: string) => list(archiveDir(stateDir), true).filter(isName).some((project) => list(leavingDir(stateDir, project), true).length > 0);

export async function archiveCommand(flags: Record<string, string | true>, io: Io): Promise<number> {
	const { stateDir } = io, say = (result: Record<string, unknown>, text: string) => io.out(flags.json === true ? `${JSON.stringify(result)}\n` : `${text}\n`);
	if (flags.on === true) (lstatSync(offMarker(stateDir), { throwIfNoEntry: false }) && rmSync(offMarker(stateDir)));
	if (flags.off === true) {
		mkdirSync(archiveDir(stateDir), { recursive: true, mode: 0o700 });
		if (!archiveOff(stateDir)) writeFileSync(offMarker(stateDir), "", { mode: 0o600 });
		for (let left = io.waitMs ?? 5000; left > 0 && moving(stateDir); left -= 100) await sleep(100);
		const { back, failed } = restoreAll(io);
		say({ on: false, back, failed }, [`archiving is off; ${back} finished train${back === 1 ? "" : "s"} put back into the live folder`, ...failed.map((f) => `not put back: ${f.project} ${f.code}: ${f.error}`)].join("\n"));
		return failed.length ? 1 : 0;
	}
	const projects = archivedCodes(stateDir).map((p) => ({ project: p.project, trains: p.codes.length })), on = !archiveOff(stateDir), total = projects.reduce((n, p) => n + p.trains, 0);
	say({ on, trains: total, projects }, [`archiving is ${on ? "on" : "off"}; ${total} finished train${total === 1 ? "" : "s"} in ${join(stateDir, "trainarchive")}`, ...projects.map((p) => `  ${p.project}: ${p.trains}`)].join("\n"));
	return 0;
}
