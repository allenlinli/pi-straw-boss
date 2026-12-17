import type { EventBinding, EventReader } from "../history/file.ts";
import { verifiedSession } from "./eventsession.ts";
import type { Slot } from "./record.ts";
import { readRun } from "./towerrunstore.ts";

/** A cached registry entry or a ledger row identifies a run; it does not freeze that run's permission to read. */
export function eventReader(slot: Slot, binding: EventBinding, file: string | undefined): EventReader {
	const { workspace, run, session } = binding;
	function check(fd?: number) {
		if (!file || !workspace || !run || !session) return;
		const current = readRun(slot, workspace, run);
		if (!current || current.id !== run || current.file !== file || current.eventSession?.id !== session) return;
		return verifiedSession(slot, workspace, current, fd);
	}
	return Object.assign(() => check()?.file, { binding, check });
}
