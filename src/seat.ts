import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Pane, Session } from "./herdr.ts";
import type { CoordinatorDuty } from "./duty.ts";
import { holderOf, type LockDeps, takeLock } from "./server/trainlock.ts";
import type { Kit } from "./state.ts";
import { checkoutProject } from "./train/appsconfig.ts";
import { isName } from "./train/spec.ts";

// A duty only one main of a project may hold: the releaser's (release.ts) and the lead's (lead.ts). Cross-process and independent of pane names or
// token TTL: the gate's atomic link and dead-process recovery, in a directory of its own (never a train gate or a heavy slot).
export type SeatFolder = "releasers" | "leads";
const directory = (dir: string, folder: SeatFolder, project: string) => join(dir, folder, project);
/** No `ps` for the start time: a lookup also asks for a live session of that id, and the server looks on its main thread. */
const CHEAP: LockDeps = { startOf: () => undefined };

/** The session id in a project's seat, whose process still runs. The lock alone is no recipient: see `seatMain`. */
export const seatOwner = (dir: string, folder: SeatFolder, project: string, deps?: LockDeps) => holderOf(directory(dir, folder, project), "main", deps)?.train;

const heirFile = (dir: string, folder: SeatFolder, project: string) => join(directory(dir, folder, project), "heir.json");
/** The successor a holder that handed over passed the seat to, until the next holder sits down. */
export function seatHeir(dir: string, folder: SeatFolder, project: string): string | undefined {
	try {
		const { to } = JSON.parse(readFileSync(heirFile(dir, folder, project), "utf8")) as { to?: unknown };
		return typeof to === "string" && to ? to : undefined;
	} catch { return undefined; }
}
const seated = (dir: string, folder: SeatFolder, project: string) => seatOwner(dir, folder, project, CHEAP) ?? seatHeir(dir, folder, project);

/** The seat's owner as a live main of the seat's duty: the lock's session, matched against the net at each call. */
export function seatMain(dir: string, folder: SeatFolder, project: string, duty: CoordinatorDuty, sessions: readonly Session[], ps: readonly Pane[]): { session: Session; pane: Pane } | undefined {
	const owner = seated(dir, folder, project), session = sessions.find(x => x.id === owner), pane = ps.find(p => p.pane_id === session?.herdrLocation?.paneId);
	return session && pane?.tokens?.sb_role === "main" && pane.tokens.sb_duty === duty ? { session, pane } : undefined;
}
/** The session ids in every project's seat, for a reader that already holds the live net. */
export function seatSessions(dir: string, folder: SeatFolder): Set<string> {
	let projects: string[] = [];
	try { projects = readdirSync(join(dir, folder)).filter(isName); } catch { /* no seat yet */ }
	return new Set(projects.flatMap((project) => seated(dir, folder, project) ?? []));
}

/** `what` names the seat in the refusal to a session that may hold none; `taken` words the refusal of a seat that is held or unavailable. */
export function projectSeat({ pi, cfg, guiDir, me, s }: Kit, folder: SeatFolder, what: string, taken: (project: string, owner: string | undefined) => string) {
	let held: { project: string; leave(): void } | undefined;
	const leave = () => { held?.leave(); held = undefined; };
	pi.on("session_shutdown", leave);
	const project = () => {
		const read = checkoutProject(cfg.cwd(), { fileless: folder === "leads" });
		if (!read.ok) throw new Error(read.refusal);
		return read.project;
	};
	return {
		leave,
		/** The project of this checkout; throws while it is unknown. */
		project,
		/** Who sits there now, by the lock alone; undefined too while the project is unknown. */
		owner: () => { try { return seatOwner(guiDir, folder, project()); } catch { return undefined; } },
		/** Whether a main that handed over left the seat to this session. */
		passed: () => { try { return seatHeir(guiDir, folder, project()) === me(); } catch { return false; } },
		/** Sits down and returns the project. */
		take(): string {
			const at = project();
			if (!me() || s.stopped || s.openedBy?.startsWith("link:")) throw new Error(`Only a local main can take ${what}`);
			if (held?.project === at) return at;
			const lock = takeLock(directory(guiDir, folder, at), "main", { train: me(), step: 0 });
			if (!lock.ok) throw new Error(taken(at, lock.holder?.train));
			leave();
			held = { project: at, leave: lock.release };
			rmSync(heirFile(guiDir, folder, at), { force: true });
			return at;
		},
		/** Leaves the seat to `to`, which then takes it itself; the pass is written first, so the project is never without a holder or an heir. */
		pass(to: string) {
			if (!held) return;
			const file = heirFile(guiDir, folder, held.project), temp = `${file}.${process.pid}.tmp`;
			mkdirSync(directory(guiDir, folder, held.project), { recursive: true, mode: 0o700 });
			writeFileSync(temp, JSON.stringify({ to, from: me(), at: cfg.now() }), { mode: 0o600 });
			renameSync(temp, file);
			leave();
		},
	};
}
