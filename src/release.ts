import type { Pane, Session } from "./herdr.ts";
import { integratorOf } from "./integrator.ts";
import { projectSeat, seatMain, seatOwner } from "./seat.ts";
import type { Kit } from "./state.ts";
import { checkoutProject } from "./train/appsconfig.ts";

export const releaseSeat = (kit: Kit) => projectSeat(kit, "releasers", checkoutProject, "release duty", (project) => `Project ${project} already has a releaser or its seat is unavailable. Use call_peer to: releaser.`);

/** The releaser's question never follows a display name across projects. Older integrators
 * lack an opener marker; in that case verify their checkout against the releaser's project. */
export function checkReleasePair(dir: string, project: string, from: string, pane: Pane) {
	const opened = integratorOf(pane.tokens?.sb_opened_by);
	const read = !opened && pane.cwd && checkoutProject(pane.cwd);
	if (seatOwner(dir, "releasers", project) !== from || (opened ?? (read && read.ok && read.project)) !== project)
		throw new Error(`Cannot verify both release peers for project ${project}; check their checkouts and duties.`);
}

/** The lock alone isn't a recipient. Match its session against a live release main on each send. */
export function liveReleaser(dir: string, project: string, sessions: readonly Session[], ps: readonly Pane[]) {
	const found = seatMain(dir, "releasers", project, "releaser", sessions, ps);
	if (!found) throw new Error(`Project ${project} has no live releaser. Have a local main use /boss releaser.`);
	return { id: found.session.id, what: `the releaser of project ${project}` };
}
