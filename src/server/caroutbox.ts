import { endOf, noticeStatus, type CarFile, type CarView, type NoticeRecord, type StateEntry, type StateNotice } from "../train/cars.ts";
import type { Unconfirmed } from "./carkeep.ts";
import { stillOwes } from "./cartodos.ts";

interface Pending { project: string; name: string; file: CarFile; entry: StateEntry; notice?: StateNotice }
interface Source { file: CarFile; notice?: NoticeRecord }

/** Only the sender sees an ended file restored from disk. Never replay a receipt from this copy. */
export function pendingNotices(cars: ReadonlyMap<string, ReadonlyMap<string, Source>>, history: Iterable<Unconfirmed>): Pending[] {
	const out: Pending[] = [];
	for (const [project, held] of cars) {
		for (const [name, h] of held) {
			for (const entry of h.file.states) {
				const notice = h.notice?.states[entry.state];
				if (notice?.deliveredAt || notice?.recordedAt) continue;
				out.push({ project, name, file: h.file, entry, ...(notice ? { notice } : {}) });
			}
		}
	}
	for (const { project, key, delivery } of history) {
		if (!delivery) continue;
		const entry = endOf(delivery.file)!;
		const notice = delivery.notice.states[entry.state], settled = notice?.deliveredAt ?? notice?.recordedAt ?? notice?.escalatedAt;
		if (settled || (notice?.waivedAt && !stillOwes({ project, key, ...delivery }))) continue;
		out.push({ project, name: key, file: delivery.file, entry, ...(notice ? { notice } : {}) });
	}
	return out.sort((a, b) => a.entry.at.localeCompare(b.entry.at));
}

/** The notice gate needs only the matching end and its time. No restored terminal entry is added to the car. */
export function historyView(u: Unconfirmed): CarView {
	const view: CarView = { file: structuredClone(u.file), unconfirmed: "restart", ...(u.notice ? { notice: structuredClone(u.notice) } : {}) };
	if (u.delivery) {
		const end = endOf(u.delivery.file)!;
		if (end.state !== "received") view.terminalNotice = { state: end.state, at: end.at, settled: noticeStatus(u.delivery.notice, end.state).kind !== "pending" };
	}
	return view;
}
