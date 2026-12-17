import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hostCancel, hostChildren, type HostChild, type CancelResult } from "../host/park.ts";

export interface Session { getSessionFile(): string | undefined; getSessionId(): string; getBranch(): readonly unknown[] }
export interface ParkHost {
	controls?(session: Session): boolean;
	children?(session: Session): HostChild[];
	cancel?(id: string, session: Session): Promise<CancelResult>;
}
export interface ParkReport { op: "park" | "unpark"; count: number; names: string[]; skipped: string[]; failed: string[] }
export const refused = (op: ParkReport["op"]): ParkReport => ({ op, count: 0, names: [], skipped: [], failed: ["this session no longer controls the subagent host"] });

// Capture the load before queueing. By the time git answers, the process-wide cancel handler may belong to the successor.
export function parkingQueue(pi: ExtensionAPI, deps: ParkHost) {
	const children: NonNullable<ParkHost["children"]> = deps.children ?? hostChildren;
	const cancel: NonNullable<ParkHost["cancel"]> = deps.cancel ?? hostCancel;
	let sm: Session | undefined, generation = 0, pending = 0, queue: Promise<unknown> = Promise.resolve();
	pi.on("session_start", (_event, ctx) => { generation++; sm = ctx.sessionManager; });
	pi.on("session_shutdown", () => { generation++; sm = undefined; });

	function one(op: ParkReport["op"], source: Session | undefined, fn: (session: Session, controls: () => boolean) => Promise<ParkReport>) {
		const load = generation, id = source?.getSessionId(), file = source?.getSessionFile();
		const controls = () => !!source && !!sm && generation === load && sm.getSessionId() === id && sm.getSessionFile() === file &&
			source.getSessionId() === id && source.getSessionFile() === file && (deps.controls?.(source) ?? true);
		if (!controls()) return Promise.resolve(refused(op));
		pending++;
		const next = queue.then(() => source && controls() ? fn(source, controls) : refused(op)).finally(() => { pending--; });
		queue = next.catch(() => {});
		return next;
	}

	async function stop(id: string, session: Session, controls: () => boolean): Promise<CancelResult> {
		if (!controls()) return { details: { error: "session lost control before cancellation" } };
		try { return await cancel(id, session); }
		catch (error) { return { details: { error: error instanceof Error ? error.message : String(error) } }; }
	}
	return { one, children, stop, current: () => sm, busy: () => pending > 0 };
}
