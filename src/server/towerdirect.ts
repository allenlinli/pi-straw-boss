import { ForwardAsBefore, INTEGRATOR } from "../integrator.ts";
import type { Opened, OpenRequest } from "../opener.ts";
import { bodyOf } from "../header.ts";
import type { Reach } from "../reach.ts";
import { deliveryId } from "./towerseen.ts";

// The door of a project's integrator (docs/specs/2026-12-02-tower-direct.md §1): a car slip goes to the project's one integrator, found or opened by the opener (opener.ts, `role: "integrator"`), and is forwarded to it as its
// sender wrote it, stamped `fwd`/`fwd-from` and a delivery id. A tower run's `boss_open_main` (runtools.ts) and the intake's direct path call the same function, so the door has one implementation.

/** A car slip's event: the 16-hex id its forward is stamped with, its sender as the broker named it, and its own text. */
export interface SlipEvent { fwd: string; from: { id: string; name?: string }; text: string }
/**
 * What one send is, for its delivery id (runs.ts `deliveryOf`): its tool, its target, its text, and the flags of its header that change how the receiver handles it, as the header carries them (`SEND_ARGS`). Two sends that
 * differ in any have two ids; a retry of the same send has the same (MIDRUN4-F010, MIDRUN5-F010: a send that expects a reply is no retry of one that does not).
 */
export const sendOf = (tool: string, target: string, text: string, flags: Record<string, string | boolean | undefined> = {}) => `${tool}\n${target}\n${JSON.stringify(Object.entries(flags).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)))}\n${text}`;

/** The kept integrators the door named for a slip (`ForwardAsBefore`), by the tower and the slip's event id: a forward of that slip goes to one of them and to no other session. Kept for the server's life; the door is asked again after a restart. */
export const namedFor = new Map<string, readonly string[]>();

/** What the door needs: the tower's opener for an integrator, its reach, its identity, the route tables' witness of a main opened for a device, and for an ally run the project its team binds and its device. */
export interface SlipDoor {
	openIntegrator?(request: OpenRequest): Promise<Opened>;
	reach: Pick<Reach, "post">;
	identity: string;
	openedFor?(session: string): string | undefined;
	openedAnywhere?(session: string): string | undefined;
	project?: string;
	/** The device of an ally run, whose forward is marked `remote:<device>`. */
	device?: string;
}

/**
 * The opener asked for the slip's integrator, or with `dry` only for its refusals: an ally run below `dispatch` asks so before the gate, so a call the opener refuses spends no Allow (RR151-F005).
 * The project is the checkout's, read by the opener; the run's word, when it gives one, only has to agree. An ally run's open stays inside the project its team binds here.
 */
export function askOpener(host: SlipDoor, { project, event }: { project?: string; event: SlipEvent }, ally: boolean, dry = false): Promise<Opened> {
	if (!host.openIntegrator) throw new Error("This tower opens no integrator");
	return host.openIntegrator({ request: bodyOf(event.text), sender: event.from.id, role: INTEGRATOR, ...(project !== undefined ? { project } : {}), ...(ally ? { within: host.project ?? "" } : {}), ...(dry ? { dry } : {}) }).catch((error: Error) => {
		// The project runs integrators of its own (0.73: the boss's, one per app): the door opened nothing, and a local run forwards the slip as it did then. It is told here the event id it is shown nowhere else, so `forward` can name it.
		if (!(error instanceof ForwardAsBefore)) throw error;
		// The route tables are the second witness here too: a peer's main that answers as an integrator (its pane token cleared) is no target of a forward.
		const peers = error.mains.filter((m) => (host.openedAnywhere ?? host.openedFor)?.(m.id) !== undefined);
		if (peers.length) throw new Error(`${peers.map((m) => `${m.name} (session ${m.id})`).join(", ")} answers as an integrator of this project and was opened for a teammate's device, so no slip goes to it and nothing opens beside it. The boss closes it or renames it.`);
		// The forward of this slip goes to one of the integrators named here and to no other session.
		if (!ally) (namedFor.size > 500 && namedFor.clear(), namedFor.set(`${host.identity} ${event.fwd}`, error.mains.map((m) => m.id)));
		throw new Error(`${error.message} ${ally ? "An ally run forwards no slip: tell the sender that its car waits for the boss of this computer, whose integrators take slips from this computer's own tower runs." : `Forward it in this run with tower_reply: to (that integrator's session id), message (the slip exactly as it came), forward: "${event.fwd}" (the id of the event this slip came in; the code stamps its sender from it and sends the event's own text).`}`);
	});
}

/**
 * The project's one integrator found or opened as the tower's own main, and the slip forwarded to it as its sender wrote it, under the stamp a forward carries (`fwd`, `fwd-from`), so the car book and the integrator's guard know
 * its coordinator. Nothing of the forwarded text is the caller's: a run that a peer's words reach cannot change a slip's `auth`. Throws when the door refuses, or the integrator did not take the slip.
 */
export async function deliverSlip(host: SlipDoor, slip: { project?: string; event: SlipEvent }, ally: boolean): Promise<{ opened: Opened; named: string; body: string; stamped: { fwd: string; fwdFrom: string } }> {
	const { project, event } = slip;
	const body = bodyOf(event.text), stamped = { fwd: event.fwd, fwdFrom: event.from.id };
	const opened = await askOpener(host, slip, ally), named = opened.integrator ?? project ?? "";
	// The route tables are the second witness that the main found is no device's (the first is its pane token, integrator.ts): a peer's main takes no project's slips, whatever name and kind it carries, in whichever workspace it was opened.
	if ((host.openedAnywhere ?? host.openedFor)?.(opened.main) !== undefined) throw new Error(`The main that answers as the integrator of project ${named} (session ${opened.main}) was opened for a teammate's device, so no slip goes to it; a project's integrator is this computer's own. The boss closes it or renames it.`);
	const result = await host.reach.post(opened.main, body, "tower_reply", "session", false, ally && host.device ? `remote:${host.device}` : undefined, undefined, { ...stamped, dlv: deliveryId(stamped.fwd, sendOf("tower_reply", opened.main, body, { reply: false })) }, true);
	if (result.status !== "sent") throw new Error(`The integrator of project ${named} (session ${opened.main}) ${opened.repeated ? "runs" : "was opened"} but did not take the slip: ${result.status} ${result.code ?? ""} ${result.detail ?? ""}`.trim());
	return { opened, named, body, stamped };
}
