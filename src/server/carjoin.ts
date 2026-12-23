import { boardPath, endOf as boardEnd, readBoard, readEnd } from "../train/board.ts";
import type { CarFile } from "../train/cars.ts";
import { openHeads } from "../train/takeback.ts";
import { requiredTargets, type TrainDeployment } from "../train/targets.ts";
import { type BookDeps, type TrainRecord, refusal } from "./carcontext.ts";

// A car that joins a train already open (boss 2026-12-05, 「允許在合併前加入」; the receipt for train 2026-12-04-zj, taken silently while the server's record of that train kept only its manifest's heads, so the train's train_car, its set
// and the integrator's land with carrier all refused a car that merged). The integrator's own receipt (`received`, `train: <code>`) that names a train this server opened for that integrator, of the car's app, adds the car's head to the
// train's record and to its open's row in the opener ledger (`joinOpen`), so `cars-read`, the train's sets, a land with carrier and a take-back after a restart all count it, as long as the train is still forming (it has not run its round-1
// assemble). The train is told once (`tellTrain`). A train never adds a car: `received` is the integrator's alone. Nothing marks a car that already merged as landed (the boss: 「不補記，讓它過期」).

/** As many heads as the record of an open keeps (carlanding.ts `noteTrain`). */
const MAX_HEADS = 64;

/** A car a receipt joined to a train: the train's record and what the train is told of the car. */
export interface Joined { deployment?: TrainDeployment; record: TrainRecord; car: { ticket: string; app: string; head: string } }

/**
 * Whether train `at` is past forming (`past`: it ran its round-1 assemble, or ended), cannot be told (`unsure`), or neither (undefined). The server learns it from two places: a state the train set on one of its cars in the book, other than
 * `returned` (a car round 1's assemble leaves out is returned while that assemble is still pending; `dropped` and `landed` come only after a round ran), and the train's board, written by its guard: an `end.json` that holds, a round past 1, or a
 * step other than `hold` that has started. A train writes its board, so a board can only refuse here. A board that is there and does not read cannot be told; nor can a missing one once the train is `running` (it registered with the server,
 * and its guard writes the board at its first step): only a train that has not started yet is taken as forming without one. A finished train in the archive is brought back before this is asked (carbook.ts `setNow`).
 */
export function forming(stateDir: string, at: { project: string; code: string }, cars: readonly CarFile[], running: boolean): { past: string } | { unsure: string } | undefined {
	const set = cars.flatMap((f) => f.states).find((s) => s.by.role === "train" && s.state !== "returned");
	if (set) return { past: `it set a car ${set.state}` };
	let file: string;
	try { file = boardPath(stateDir, at.project, at.code); } catch { return { past: "its code names no board" }; }
	const end = readEnd(file).end, read = readBoard(file);
	if (!read.ok) return end ? { past: `it ended (${end.outcome})` } : !/ENOENT/.test(read.reason) ? { unsure: `has a board that cannot be read (${read.reason.slice(0, 120)})` } : running ? { unsure: "runs and has written no board yet" } : undefined;
	const board = read.board;
	if (end && boardEnd(board, end)) return { past: `it ended (${end.outcome})` };
	if (board.round > 1) return { past: `its board is at round ${board.round}` };
	const begun = board.steps.find((s) => s.kind !== "hold" && s.status !== "pending");
	return begun ? { past: `its ${begun.kind} step #${begun.id} is ${begun.status.replace("_", " ")}` } : undefined;
}
function refuseForming(code: string, state: ReturnType<typeof forming>): void {
	if (state && "past" in state) throw refusal(`sb: train ${code} already assembled; receive this car for the next train (${state.past})`);
	if (state) throw refusal(`sb: train ${code} ${state.unsure}, so whether it ran its round-1 assemble cannot be told: try again once its board shows its steps, or receive this car for the next train`);
}

/**
 * The train a receipt joins the car to, or undefined when the receipt joins none (no train of that code is held, the head is of its manifest already, or the train was opened for another integrator: received as before). A train past forming
 * refuses the receipt; so does one of another app, and one whose open read no base or no remote the car's `landed` could be checked against (the check of carlanding.ts `landed`, which a car of the manifest gets). The receipt's own checks
 * (the slip, and the head not on the base: carlanding.ts `unlanded`) run before this, as for any car. With no record of the train, a tower's opener ledger that keeps its open for this integrator means the server restarted since: the receipt
 * of a car outside that open is refused until the integrator reopens the train (RV-F001); the ledger row alone joins nothing.
 */
export function joining(d: Pick<BookDeps, "stateDir" | "openOf">, at: { project: string; code: string }, record: TrainRecord | undefined, car: Joined["car"] & { session: string; label: string }, cars: readonly CarFile[], running: boolean): Joined | undefined {
	const code = at.code;
	if (!record) {
		const open = d.openOf?.(at.project, code), kept = open?.kept;
		if (!open || open.sender !== car.session || !kept || !Array.isArray(kept.heads) || openHeads(kept).includes(car.head)) return undefined;
		refuseForming(code, forming(d.stateDir, at, cars, false));
		throw refusal(`sb: sb server restarted; reopen train ${code} first, then receive this car (the server holds no open of train ${code} since its start, and a tower's opener ledger keeps that train's open for this integrator: ask the tower to open it again on the same manifest)`);
	}
	if (record.heads.includes(car.head) || record.integrator !== car.session) return undefined;
	refuseForming(code, forming(d.stateDir, at, cars, running));
	if (record.app && record.app !== car.app) throw refusal(`sb: train ${code} carries app ${record.app}, not ${car.app}: receive car ${car.label} for a train of app ${car.app}`);
	if (record.heads.length >= MAX_HEADS) throw refusal(`sb: train ${code} holds ${MAX_HEADS} cars, as many as a train takes; receive this car for the next train`);
	const own = record.appUrls !== undefined && Object.hasOwn(record.appUrls, car.app), url = own ? record.appUrls![car.app] : record.url;
	const missing = !record.base ? "no base" : !url ? `no remote of ${own ? `app ${car.app}'s own repository` : "the project"}` : undefined;
	if (missing) throw refusal(`sb: car ${car.label} cannot join train ${code}: its open read ${missing}, so the car's landing could not be checked; receive it for the next train`);
	return { record, car: { ticket: car.ticket, app: car.app, head: car.head } };
}

/** The car joins the train: its head goes into the train's record and its open's ledger row, and the log says so. Called once the receipt is set. */
export function join(d: Pick<BookDeps, "joinOpen" | "log">, record: TrainRecord, head: string, deployment?: TrainDeployment): void {
	try { d.joinOpen?.(record.project, record.code, head, deployment); } catch (error) {
		d.log?.("train-car-join-ledger", { project: record.project, code: record.code, error: (error as Error).message.slice(0, 200) });
		if (deployment) throw refusal(`sb: train ${record.code} could not keep the joined car's deployment requirements; try again`);
	}
	if (deployment) record.deployment = deployment;
	if (!record.heads.includes(head)) record.heads.push(head);
	d.log?.("train-car-joined", { project: record.project, code: record.code, head });
}

/** Tells the train, once, that a car joined it and must be assembled in round 1 (RV-F002), and words for the integrator whether it was told. A send that fails is the integrator's to repeat: nothing tries it again. */
export async function tellJoined(d: Pick<BookDeps, "tellTrain" | "log">, { record, car }: Joined): Promise<string> {
	const targets = record.deployment ? requiredTargets(record.deployment) : [];
	const owed = targets.length ? ` The train must deploy and verify ${targets.join(", ")} before landing any car.` : "";
	const text = `sb: car ${car.ticket} (app ${car.app}, head ${car.head}) joined train ${record.code}: your integrator received it for this train after its open, so your manifest does not name it. Assemble it in round 1 with the manifest's cars and set its fate with train_car as theirs; train_car finds it among the cars the sb server holds for this train.${owed}`;
	let told: string | false = false;
	try { told = (await d.tellTrain?.(record.session, text)) ?? false; } catch { told = false; }
	d.log?.("train-car-join-told", { project: record.project, code: record.code, head: car.head, told: told || "no" });
	const word = told ? "was told to assemble it in round 1" : `could not be told: tell it yourself to assemble car ${car.ticket} in round 1`;
	return `It joined train ${record.code}, which had not run its round-1 assemble; the train (session ${record.session}) ${word}.${owed}`;
}
