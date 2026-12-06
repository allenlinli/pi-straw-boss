import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// `capacity_adjust` (the boss's decision A2, 2026-12-06): a standing main moves a linked unattended box's worker cap by up to ±2 points from the box's own `capacity.budget`, without asking the boss.
// Registered with the net tools and active only while the session is a standing main on an attended computer with Straw Link set up, so no other main's tool set grows. The sb server checks the caller
// again and sends it (server/capadjustops.ts); the box applies it within its band (capadjust.ts) and answers.

export const ADJUST_TOOL = "capacity_adjust";
export const ADJUST_DESCRIPTION = "Move a linked unattended box's worker cap by delta points (-2 to 2) from its boss's capacity.budget; 0 puts it back. More than 2 is the boss's: ask. Answers the box's cap or its refusal.";

export interface CapAdjustToolDeps {
	pi: Pick<ExtensionAPI, "registerTool" | "on" | "getActiveTools" | "setActiveTools">;
	/** The session is a standing main of an attended computer with Straw Link set up (and no tower or tower run). */ standing(): boolean;
	/** The turn is a teammate's (a remote turn): it moves no cap. */ remote(): boolean;
	/** The request to the sb server's link ops (link/runtime.ts `waitOp`); throws with the refusal. */ ask(op: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function createCapAdjustTool(d: CapAdjustToolDeps) {
	let registered = false;
	d.pi.on("before_agent_start", () => {
		if (!registered) return;
		const active = d.pi.getActiveTools(), want = d.standing() ? [...new Set([...active, ADJUST_TOOL])] : active.filter((name) => name !== ADJUST_TOOL);
		if (want.length !== active.length) d.pi.setActiveTools(want);
	});
	return {
		/** With the net tools of a joined session. */
		addTool() {
			if (registered) return;
			registered = true;
			d.pi.registerTool({
				name: ADJUST_TOOL, label: ADJUST_TOOL, description: ADJUST_DESCRIPTION, defaultActive: false,
				parameters: Type.Object({ device: Type.String(), delta: Type.Number(), why: Type.String() }),
				execute: async (_id, { device, delta, why }) => {
					if (!d.standing()) throw new Error("Only a standing main of an attended computer with Straw Link moves a box's worker cap; ask it, or the boss");
					if (d.remote()) throw new Error("A teammate's turn moves no box's worker cap");
					const answer = await d.ask({ op: "cap-adjust", device, delta, why });
					return { content: [{ type: "text" as const, text: String(answer.text ?? "") }], details: { device, delta } };
				},
			});
		},
	};
}
