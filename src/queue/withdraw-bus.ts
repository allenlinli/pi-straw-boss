import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { DeviceSide } from "../workercap.ts";

const EVENT = "straw-boss:withdraw-queued";
interface Request { name: string; withdrawn?: string }

/** Only the admitting main listens. The request has no caller-supplied session, directory, or ticket id. */
export function registerWithdrawal(pi: ExtensionAPI, device: Pick<DeviceSide, "session" | "queue">): void {
	const off = pi.events.on(EVENT, raw => {
		const r = raw as Partial<Request> | null, me = device.session();
		if (!me || typeof r?.name !== "string") return;
		const t = device.queue?.withdraw(me, r.name);
		if (t) r.withdrawn = t.name;
	});
	pi.on("session_shutdown", () => off());
}

export function requestWithdrawal(pi: ExtensionAPI, name: string): string | undefined {
	const r: Request = { name };
	pi.events.emit(EVENT, r);
	return r.withdrawn;
}
