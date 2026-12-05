import { boardPath, endOf as boardEnd, readBoard, readEnd } from "../train/board.ts";
import type { CarFile } from "../train/cars.ts";
import { type BookDeps, type TrainRecord, refusal } from "./carcontext.ts";

// A car that joins a train already open (boss 2026-12-05, 「允許在合併前加入」; the receipt for train 2026-12-04-zj, taken silently while the server's record of that train kept only its manifest's heads, so the train's train_car, its set
// and the integrator's land with carrier all refused a car that merged). The integrator's own receipt (`received`, `train: <code>`) that names a train this server opened for that integrator, of the car's app, adds the car's head to the
// train's record and to its open's row in the opener ledger (`joinOpen`), so `cars-read`, the train's sets, a land with carrier and a take-back after a restart all count it, as long as the train has not run its round-1 assemble. A train
// never adds a car: `received` is the integrator's alone. Nothing marks a car that already merged as landed (the boss: 「不補記，讓它過期」).

/** As many heads as the record of an open keeps (carlanding.ts `noteTrain`). */
const MAX_HEADS = 64;

/**
 * Why train `record` takes no car any more, or undefined while it has not run its round-1 assemble. The server learns that from two places: a state the train set on one of its cars in the book (only a train that formed sets one), and the
 * train's board, written by its guard: an `end.json` that holds, a round past 1, a car its assemble removed, or a step other than `hold` that has started. A train writes its board, so a board can only refuse here: a board that is there and
 * does not read refuses too, since what it says cannot be told; a train that has written none is open and has not begun.
 */
export function assembled(stateDir: string, record: TrainRecord, cars: readonly CarFile[]): string | undefined {
	const set = cars.flatMap((f) => f.states).find((s) => s.by.role === "train");
	if (set) return `it set a car ${set.state}`;
	let file: string;
	try { file = boardPath(stateDir, record.project, record.code); } catch { return "its code names no board"; }
	const end = readEnd(file).end, read = readBoard(file);
	if (!read.ok) return end ? `it ended (${end.outcome})` : /ENOENT/.test(read.reason) ? undefined : `its board cannot be read (${read.reason.slice(0, 120)})`;
	const board = read.board;
	if (end && boardEnd(board, end)) return `it ended (${end.outcome})`;
	if (board.round > 1 || board.removed?.length) return `its board is at round ${board.round}${board.removed?.length ? " with cars removed" : ""}`;
	const begun = board.steps.find((s) => s.kind !== "hold" && s.status !== "pending");
	return begun ? `its ${begun.kind} step #${begun.id} is ${begun.status.replace("_", " ")}` : undefined;
}

/**
 * The train a receipt joins the car to, or undefined when the receipt joins none (no train of that code is held, the head is of its manifest already, or the train was opened for another integrator: received as before). A train that
 * assembled, ended or set a car refuses the receipt; so does one of another app, and one whose open read no base or no remote the car's `landed` could be checked against (the check of carlanding.ts `landed`, which a car of the
 * manifest gets). The receipt's own checks (the slip, and the head not on the base: carlanding.ts `unlanded`) run as for any car.
 */
export function joining(stateDir: string, record: TrainRecord | undefined, car: { app: string; head: string; session: string; label: string }, cars: readonly CarFile[]): TrainRecord | undefined {
	if (!record || record.heads.includes(car.head) || record.integrator !== car.session) return undefined;
	const code = record.code, why = assembled(stateDir, record, cars);
	if (why) throw refusal(`sb: train ${code} already assembled; receive this car for the next train (${why})`);
	if (record.app && record.app !== car.app) throw refusal(`sb: train ${code} carries app ${record.app}, not ${car.app}: receive car ${car.label} for a train of app ${car.app}`);
	if (record.heads.length >= MAX_HEADS) throw refusal(`sb: train ${code} holds ${MAX_HEADS} cars, as many as a train takes; receive this car for the next train`);
	const own = record.appUrls !== undefined && Object.hasOwn(record.appUrls, car.app), url = own ? record.appUrls![car.app] : record.url;
	const missing = !record.base ? "no base" : !url ? `no remote of ${own ? `app ${car.app}'s own repository` : "the project"}` : undefined;
	if (missing) throw refusal(`sb: car ${car.label} cannot join train ${code}: its open read ${missing}, so the car's landing could not be checked; receive it for the next train`);
	return record;
}

/** The car joins the train: its head goes into the train's record and its open's ledger row, and the log says so. Called once the receipt is set. */
export function join(d: Pick<BookDeps, "joinOpen" | "log">, record: TrainRecord, head: string): void {
	if (!record.heads.includes(head)) record.heads.push(head);
	try { d.joinOpen?.(record.project, record.code, head); } catch (error) { d.log?.("train-car-join-ledger", { project: record.project, code: record.code, error: (error as Error).message.slice(0, 200) }); }
	d.log?.("train-car-joined", { project: record.project, code: record.code, head });
}
