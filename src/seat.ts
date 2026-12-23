import { join } from "node:path";
import type { Pane, Session } from "./herdr.ts";
import type { CoordinatorDuty } from "./duty.ts";
import { holderOf, takeLock } from "./server/trainlock.ts";
import type { Kit } from "./state.ts";
import { checkoutProject } from "./train/appsconfig.ts";

// A duty only one main of a project may hold: the releaser's (release.ts). Cross-process and independent of pane names or
// token TTL: the gate's atomic link and dead-process recovery, in a directory of its own (never a train gate or a heavy slot).
export type SeatFolder = "releasers";
const directory = (dir: string, folder: SeatFolder, project: string) => join(dir, folder, project);

/** The session id in a project's seat, whose process still runs. The lock alone is no recipient: see `seatMain`. */
export const seatOwner = (dir: string, folder: SeatFolder, project: string) => holderOf(directory(dir, folder, project), "main")?.train;

/** The seat's owner as a live main of the seat's duty: the lock's session, matched against the net at each call. */
export function seatMain(dir: string, folder: SeatFolder, project: string, duty: CoordinatorDuty, sessions: readonly Session[], ps: readonly Pane[]): { session: Session; pane: Pane } | undefined {
	const owner = seatOwner(dir, folder, project), session = sessions.find(x => x.id === owner), pane = ps.find(p => p.pane_id === session?.herdrLocation?.paneId);
	return session && pane?.tokens?.sb_role === "main" && pane.tokens.sb_duty === duty ? { session, pane } : undefined;
}

/** `what` names the seat in the refusal to a session that may hold none; `taken` words the refusal of a seat that is held or unavailable. */
export function projectSeat({ pi, cfg, guiDir, me, s }: Kit, folder: SeatFolder, what: string, taken: (project: string, owner: string | undefined) => string) {
	let held: { project: string; leave(): void } | undefined;
	const leave = () => { held?.leave(); held = undefined; };
	pi.on("session_shutdown", leave);
	return {
		leave,
		take() {
			const read = checkoutProject(cfg.cwd());
			if (!read.ok) throw new Error(read.refusal);
			if (!me() || s.stopped || s.openedBy?.startsWith("link:")) throw new Error(`Only a local main can take ${what}`);
			const { project } = read;
			if (held?.project === project) return;
			const lock = takeLock(directory(guiDir, folder, project), "main", { train: me(), step: 0 });
			if (!lock.ok) throw new Error(taken(project, lock.holder?.train));
			leave();
			held = { project, leave: lock.release };
		},
	};
}
