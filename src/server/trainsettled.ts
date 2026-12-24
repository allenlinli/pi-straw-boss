import { type CarFile, endOf, type NoticeRecord, noticeStatus } from "../train/cars.ts";
import { noticeDropped } from "./carnotices.ts";

// The one place that says an ended train is settled (docs/specs/2026-12-23-train-archive.md): nothing of it is open any more, so nobody has to look back at it. Its senders' todos belong to its end too
// (docs/specs/2026-12-23-car-settle.md, server/cartodos.ts).

/** A car of the train: the life it lived for this train, and whether it went on to another train that has not ended (its ride here is over then, whatever its file says). */
export interface SettledCar { ticket: string; life?: { file: CarFile; notice?: NoticeRecord }; elsewhere?: boolean }

/** What is still open of an ended train, in words; an empty list is a settled train. `todos` names the todo moves that are due and not made: of a car that ended, and of the departure. */
export function trainSettled(cars: readonly SettledCar[], now: number, todos: { car?(file: CarFile): string[]; departure?: string[] } = {}): string[] {
	return [...(todos.departure ?? []), ...cars.flatMap(({ ticket, life, elsewhere }) => {
		if (elsewhere) return [];
		if (!life) return [`car ${ticket} has no record`];
		const { file, notice } = life;
		if (!endOf(file)) return [`car ${ticket} has no end`];
		// A notice is over once it is told, handed to the tower, recorded for a coordinator that wrapped, or no longer tried.
		return [...file.states.filter((entry) => noticeStatus(notice, entry.state).kind === "pending" && !noticeDropped(file, entry, now)).map((entry) => `the ${entry.state} notice of car ${ticket} is not delivered`),
			...(todos.car?.(file) ?? []).map((what) => `of car ${ticket}, ${what}`)];
	})];
}
