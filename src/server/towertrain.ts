import { setTimeout as sleep } from "node:timers/promises";
import { RETIRE_WAIT_MS } from "../closing.ts";
import { bodyOf } from "../header.ts";
import { type Pane, type Session, waitFor } from "../herdr.ts";
import { type AbortProof, retryLine, unusedBoard } from "../train/preflight.ts";
import { type Retry, UnconfirmedRetry } from "../train/retry.ts";
import { liveIntegrator } from "../integrator.ts";
import { clean } from "../board.ts";
import type { LedgerRow, Opened, OpenRequest } from "../opener.ts";
import { OpenLimitError } from "../openlimits.ts";
import { boardPath, boardState, readBoard, readEnd } from "../train/board.ts";
import { TRAIN, type TrainId, trainLabel, trainToken } from "../trainrole.ts";
import { type DirectCall, directLine } from "./towerdirect.ts";

// A train's door (docs/specs/2026-11-07-train-workers.md §3.3; docs/specs/2026-12-02-tower-direct.md §7, 3.2): whose train a manifest opens, and the manifest each opened code went on. A tower run's
// `boss_open_main` with `role: "train"` (runtools.ts `trainOpenOf`) reads them.

type Net = { sessions: Session[]; ps: Pane[] };
const cut = (text: string, n: number) => text.replace(/\s+/g, " ").trim().slice(0, n);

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

// --- the direct path (docs/specs/2026-12-02-tower-direct.md §7, 3.2) ------------------------------------------------------------------------------------------------------------

/** What a train's direct path reads: the tower's identity and state folder, the net, the local opener (noted in the car book, trainnote.ts), the route tables' witness, and the close of a main this tower opened. */
export interface TrainDeps {
	stateDir: string;
	identity: string;
	read(): Promise<Net>;
	open(request: OpenRequest): Promise<Opened>;
	openedAnywhere?(session: string): string | undefined;
	close(session: string, proof?: AbortProof): Promise<unknown>;
	/** The wait between looks at a train's pane before its close; the server's own sleep when not given. */
	sleep?(ms: number): Promise<void>;
}

/** Recheck the sender at both sides of the close. Neither a successful close request nor a vanished pane alone suffices. */
function retirement(d: TrainDeps, c: DirectCall, train: TrainId, session: string): Retry {
	return { session, async confirm(opened) {
		const net = await d.read();
		trainIntegrator(net, train.project, c.from.id, id => d.openedAnywhere?.(id));
		const holders = net.ps.filter(p => p.tokens?.sb_train === trainToken(train)), owners = net.sessions.filter(s => s.id === session || s.id === opened.main || s.herdrLocation?.paneId === opened.pane);
		if (holders.length !== 1 || holders[0]?.pane_id !== opened.pane || holders[0].tokens?.sb_role !== TRAIN || holders[0].tokens.sb_opened_by !== c.from.id || owners.length !== 1 || owners[0]?.id !== opened.main || owners[0].herdrLocation?.paneId !== opened.pane) throw new OpenLimitError("Cannot verify one replacement train before handoff");
	}, async retire(old, proof) {
		const read = async () => {
			const net = await d.read();
			trainIntegrator(net, train.project, c.from.id, id => d.openedAnywhere?.(id));
			return { holders: net.ps.filter(p => p.tokens?.sb_train === proof.train || p.pane_id === old.pane), owners: net.sessions.filter(s => s.id === session || s.herdrLocation?.paneId === old.pane) };
		};
		const { holders, owners } = await read(), p = holders[0], s = owners[0];
		if (holders.length !== 1 || owners.length !== 1 || p?.pane_id !== old.pane || p.tab_id !== old.tab || p.workspace_id !== c.ws || p.agent !== "pi" || p.tokens?.sb_role !== TRAIN || p.tokens.sb_train !== proof.train || p.tokens.sb_opened_by !== c.from.id || s?.id !== session || s.herdrLocation?.paneId !== old.pane || !["ok", "current"].includes(s.herdrLocation.status) || s.status !== "idle" || !["idle", "done"].includes(p.agent_status ?? "") || !unusedBoard(d.stateDir, train)) throw new OpenLimitError("Cannot verify one idle original train in this workspace before assembly");
		const ack = await d.close(session, proof);
		if (!ack || typeof ack !== "object" || !("closed" in ack) || ack.closed !== true || !("main" in ack) || ack.main !== session) throw new OpenLimitError("The original train has not confirmed its exit");
		const gone = await waitFor(d.sleep ?? sleep, async () => {
			const live = await read();
			return !live.holders.length && !live.owners.length;
		}, RETIRE_WAIT_MS, 500);
		if (!gone) throw new OpenLimitError("The original train or its pane is still present");
	} };
}

/**
 * A train manifest opened by code (§5, 3.2): its sender must be the project's one integrator by the broker's id (`trainIntegrator`), then the opener opens the train on the message as it came, under its key of sender and
 * text, so a retry, a fallback, or a run's open of the same manifest opens one train; the integrator hears the train's session id, or the opener's refusal (a code used, `maxTrains`, integration off). A sender that
 * is not the integrator, a net that cannot be read, or an open that failed otherwise goes to the tower once with sb's note. Marked seen only after the answer or the queue.
 */
export async function directTrain(d: TrainDeps, c: DirectCall, asked: TrainId): Promise<boolean> {
	const raw = bodyOf(c.message.text), label = trainLabel(asked.code), retry = retryLine(raw);
	const prefix = /^retry-before-assembly: ([\w.-]{1,128})\r?\n/.exec(raw), body = prefix ? raw.slice(prefix[0].length) : raw;
	const refuse = (why: string, unconfirmed = false) => {
		c.seen();
		directLine(c, "train", "refused", why);
		void c.reply(`sb: ${unconfirmed ? "" : "no train opened: "}${why} No tower run woke.`, true).catch(() => undefined);
		return true;
	};
	if (retry && (!prefix || retryLine(body))) return refuse("Expected one retry-before-assembly: <full session id> line followed by the original manifest");
	const queued = (why: string, note: string) => (c.queue(note), directLine(c, "train", "fallback", why), true);
	const fallback = (why: string, note: string) => retry ? refuse(note) : queued(why, `sb did not open this train itself: ${note} Handle it as before: boss_open_main with role "train", the manifest verbatim as the request, and the integrator's session id as the sender.`);
	const net = await d.read().catch((cause: Error) => cause);
	if (net instanceof Error) return fallback("net", `the net could not be read (${cut(net.message, 80)}).`);
	let integ: Session;
	try { ({ integ } = trainIntegrator(net, asked.project, c.from.id, (id) => d.openedAnywhere?.(id))); } catch (cause) { return fallback("sender", (cause as Error).message); }
	let opened: Opened;
	try {
		opened = await d.open({ request: body, sender: integ.id, senderId: true, role: TRAIN, ...(prefix ? { retry: retirement(d, c, asked, prefix[1]!) } : {}) });
	} catch (cause) {
		const e = cause as Error;
		// The open was tried and failed: the opener keeps the failure for this manifest (RV-F002), so another open of it only repeats it; the integrator hears it and decides.
		if (retry || e instanceof OpenLimitError) return refuse(e.message, e instanceof UnconfirmedRetry);
		return queued(cut(e.message, 80), `sb could not open this train: the open failed: ${e.message.replace(/\.?$/, ".")} Tell the integrator (session ${integ.id}) with tower_reply, so it can send a new manifest; do not open it again, since the opener keeps this failure for this manifest.`);
	}
	keepManifest(manifestKey(d.stateDir, d.identity, asked.project, asked.code), integ.id, body);
	c.seen();
	directLine(c, "train", "delivered", label);
	void c.reply(opened.repeated ? `sb: ${label} of project ${asked.project} was already opened on this manifest (session ${opened.main}); nothing new opened. No tower run woke.` : `sb: opened ${label} of project ${asked.project} (session ${opened.main}) on your manifest as it came; it reports to the tower, and sb closes it after its done milestone. No tower run woke.`, true).catch(() => undefined);
	return true;
}

/** The train this tower's opener opened as session `session`, by its ledger. */
export const openedTrain = (rows: readonly LedgerRow[], session: string): TrainId | undefined => rows.find((r) => r.outcome === "opened" && r.opened?.main === session && r.opened.train)?.opened?.train;
/** Whether a train's board says it ended (`land` completed, or `train end`): its done milestone is then no judgment, and its pane closes by code. A board that is not there or does not read has not ended. */
export function trainEnded(stateDir: string, train: TrainId, now: number): boolean {
	try {
		const file = boardPath(stateDir, train.project, train.code), read = readBoard(file), end = read.ok ? readEnd(file).end : undefined;
		return read.ok && boardState(read.board, { now, alive: true, ...(end ? { end } : {}) }) === "ended";
	} catch { return false; }
}
/** How long a train's pane is waited for to be idle after its done milestone (its turn ends right after the call), in steps. */
const CLOSE_STEP_MS = 5000, CLOSE_STEPS = 24;
/**
 * Closes a train after its done milestone, once its pane is idle (a close is refused while it works, and the milestone's receipt goes before: the train's turn waits for it). Undefined when it closed or is gone; else
 * why not, which the caller hands to the tower.
 */
export async function closeTrain(d: Pick<TrainDeps, "read" | "close" | "sleep">, session: string, fallback: (ms: number) => Promise<void>): Promise<string | undefined> {
	const sleep = d.sleep ?? fallback;
	for (let step = 0; ; step++) {
		const net = await d.read().catch((cause: Error) => cause);
		if (!(net instanceof Error)) {
			const s = net.sessions.find((x) => x.id === session), status = net.ps.find((p) => p.pane_id === s?.herdrLocation?.paneId)?.agent_status;
			if (!s) return undefined;
			if (status === "idle" || status === "done") return d.close(session).then(() => undefined, (cause: Error) => cut(cause.message, 200));
			if (step >= CLOSE_STEPS) return `it stayed ${status ?? "in an unknown state"} for ${(CLOSE_STEPS * CLOSE_STEP_MS) / 60_000} min`;
		} else if (step >= CLOSE_STEPS) return `the net could not be read (${cut(net.message, 80)})`;
		await sleep(CLOSE_STEP_MS);
	}
}
