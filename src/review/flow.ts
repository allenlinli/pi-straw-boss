// Only the sb server writes this record. The posts, not this record, decide the turn and close.
export type Launch = { state: "vacant" } | { state: "claimed"; review: string; claim: string; at: number; child?: string } | { state: "running"; child: string };
export interface Gate {
	launch?: Launch;
	invalid?: { turn: number; first: string; repeated?: true; sent?: true };
}
export type LaunchEvent =
	| { kind: "claim"; review: string; claim: string; at: number }
	| { kind: "release"; claim: string }
	| { kind: "started"; claim: string; child: string }
	| { kind: "observed"; child: string }
	| { kind: "uncertain"; claim: string; child: string };

export const transitions = [
	["vacant", "claim", "claimed"],
	["vacant", "observed", "running"], // legacy pair or a child that spoke before the host's acknowledgement
	["claimed", "observed", "running"],
	["claimed", "uncertain", "claimed"],
	["claimed", "started", "running"],
	["claimed", "release", "vacant"],
] as const;

/** Synchronous compare and save. Never return a claim to a caller before its durable write. */
export function moveLaunch(gate: Gate, event: LaunchEvent, save: () => void): boolean {
	const from = gate.launch ?? { state: "vacant" };
	const edge = transitions.find(([state, kind]) => state === from.state && kind === event.kind);
	if (!edge) return false;
	if (from.state === "claimed") {
		if ("claim" in event && event.claim !== from.claim) return false;
		if (from.child && (!("child" in event) || from.child !== event.child)) return false;
	}
	let next: Launch;
	switch (edge[2]) {
		case "vacant": next = { state: "vacant" }; break;
		case "running":
			if (!("child" in event)) return false;
			next = { state: "running", child: event.child }; break;
		case "claimed":
			if (event.kind === "claim") next = { state: "claimed", review: event.review, claim: event.claim, at: event.at };
			else if (from.state === "claimed" && event.kind === "uncertain") next = { ...from, child: event.child };
			else return false;
	}
	gate.launch = next;
	try { save(); } catch (error) { gate.launch = from; throw error; }
	return true;
}
