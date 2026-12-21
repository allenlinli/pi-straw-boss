import { join } from "node:path";
import type { Pane, Session } from "./herdr.ts";
import { integratorOf } from "./integrator.ts";
import { holderOf, takeLock } from "./server/trainlock.ts";
import type { Kit } from "./state.ts";
import { checkoutProject } from "./train/appsconfig.ts";

// Cross-process and independent of pane names or token TTL. Use the gate's atomic link and
// dead-process recovery, in a separate directory: this is never a train gate or a heavy slot.
const directory = (dir: string, project: string) => join(dir, "releasers", project);
export function releaseSeat({ pi, cfg, guiDir, me, s }: Kit) {
	let held: { project: string; leave(): void } | undefined;
	const leave = () => { held?.leave(); held = undefined; };
	pi.on("session_shutdown", leave);
	return {
		leave,
		take() {
			const read = checkoutProject(cfg.cwd());
			if (!read.ok) throw new Error(read.refusal);
			if (!me() || s.stopped || s.openedBy?.startsWith("link:")) throw new Error("Only a local main can take release duty");
			const { project } = read;
			if (held?.project === project) return;
			const lock = takeLock(directory(guiDir, project), "main", { train: me(), step: 0 });
			if (!lock.ok) throw new Error(`Project ${project} already has a releaser or its seat is unavailable. Use call_peer to: releaser.`);
			leave();
			held = { project, leave: lock.release };
		},
	};
}

const ownerOf = (dir: string, project: string) => holderOf(directory(dir, project), "main")?.train;

/** The releaser's question never follows a display name across projects. Older integrators
 * lack an opener marker; in that case verify their checkout against the releaser's project. */
export function checkReleasePair(dir: string, project: string, from: string, pane: Pane) {
	const opened = integratorOf(pane.tokens?.sb_opened_by);
	const read = !opened && pane.cwd && checkoutProject(pane.cwd);
	if (ownerOf(dir, project) !== from || (opened ?? (read && read.ok && read.project)) !== project)
		throw new Error(`Cannot verify both release peers for project ${project}; check their checkouts and duties.`);
}

/** The lock alone isn't a recipient. Match its session against a live release main on each send. */
export function liveReleaser(dir: string, project: string, sessions: readonly Session[], ps: readonly Pane[]) {
	const owner = ownerOf(dir, project);
	const session = sessions.find(x => x.id === owner), pane = ps.find(p => p.pane_id === session?.herdrLocation?.paneId);
	if (!session || pane?.tokens?.sb_role !== "main" || pane.tokens.sb_duty !== "releaser") throw new Error(`Project ${project} has no live releaser. Have a local main use /boss releaser.`);
	return { id: session.id, what: `the releaser of project ${project}` };
}
