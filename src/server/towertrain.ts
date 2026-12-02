import type { Pane, Session } from "../herdr.ts";
import { liveIntegrator } from "../integrator.ts";
import { clean } from "../board.ts";

// A train's door (docs/specs/2026-11-07-train-workers.md §3.3; docs/specs/2026-12-02-tower-direct.md §7, 3.2): whose train a manifest opens, and the manifest each opened code went on. A tower run's
// `boss_open_main` with `role: "train"` (runtools.ts `trainOpenOf`) reads them.

type Net = { sessions: Session[]; ps: Pane[] };

/** The device a session's pane says it was opened for (`sb_opened_by=link:<device id>`), when it says one. */
export const deviceToken = (net: Net, session: string): string | undefined => {
	const token = net.ps.find((p) => p.pane_id === net.sessions.find((s) => s.id === session)?.herdrLocation?.paneId)?.tokens?.sb_opened_by;
	return typeof token === "string" && token.startsWith("link:") ? token.replace(/^(link:)+/, "") : undefined;
};

/**
 * The project's one integrator on this computer (integrator.ts `liveIntegrator`), when `sender` is it by session id and it was not opened for a teammate's device (its pane token, or `opened`, a route table's witness); throws the
 * refusal otherwise, in words a run can relay.
 */
export function trainIntegrator(net: Net, project: string, sender: string, opened: (session: string) => string | undefined): { integ: Session; named: string } {
	const found = liveIntegrator(net.ps, net.sessions, project);
	if (!found) throw new Error(`No integrator of project ${project} runs on this computer: a train is opened for the project's integrator, on the manifest it sent.`);
	if ("refusal" in found) throw new Error(found.refusal);
	const integ = found.session, named = `${clean(integ.name ?? integ.id, 40)} (session ${integ.id})`;
	if (sender !== integ.id) {
		if (net.sessions.some((x) => x.name === sender && x.id !== sender)) throw new Error(`sender has to be the session id of the integrator of project ${project} (${integ.id}), not a name: a train is opened for its integrator's session alone.`);
		throw new Error(`${clean(sender, 40)} is not the integrator of project ${project} (${integ.id}): a train is opened for its integrator's session alone, on the manifest it sent.`);
	}
	if (deviceToken(net, integ.id) !== undefined || opened(integ.id) !== undefined) throw new Error(`${named} was opened for a teammate's device, so no train opens for it: a project's integrator is this computer's own.`);
	return { integ, named };
}

/** The manifest each train a run opened went on, by the server's state folder, the tower's identity, and `<project>/<code>`: a reopen of the code goes on it (`trainOpenOf`). Kept for the server's life, in memory, as the opener's ledger is. */
export const openedManifests = new Map<string, { integrator: string; text: string }>();
/** The key of a code's kept manifest. */
export const manifestKey = (stateDir: string, identity: string, project: string, code: string) => `${stateDir}\n${identity}\n${project}/${code}`;
/** Keeps the manifest a code opened on. */
export const keepManifest = (key: string, integrator: string, text: string) => void (openedManifests.size > 500 && openedManifests.clear(), openedManifests.set(key, { integrator, text }));
