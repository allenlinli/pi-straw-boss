import { restartingFresh, type ServerRecord, type Slot, touchRestarting } from "./record.ts";

/** Neither the restart reply nor a handoff writes the mark. Count from the last write we can attribute to this restart. */
function lastTouch(record: ServerRecord | undefined, owner: Owner | undefined, began: string, phase: number): number {
	if (!owner || record?.pid !== owner.pid || record.secret !== owner.secret || record.restarting?.began !== began) return phase;
	const { since } = record.restarting;
	if (typeof since !== "string" || typeof began !== "string" || !restartingFresh(record, phase)) return phase;
	const written = Date.parse(since);
	return Date.parse(began) <= written && written <= phase ? written : phase;
}

type Owner = Pick<ServerRecord, "pid" | "secret">;

/** Seed once from the reply or first probe. Even a failed attempt waits a full interval before retrying. */
export function restartTouch(slot: Slot, interval: number, phase: number, began?: string, owner?: Owner) {
	let touched: number | undefined;
	return (now: number, record?: ServerRecord) => {
		if (!began) return;
		touched ??= lastTouch(record, owner, began, phase);
		if (now - touched >= interval) {
			touched = now;
			touchRestarting(slot, now, began, owner);
		}
	};
}
