import assert from "node:assert/strict";
import { test } from "node:test";
import { runTool, type ToolHost } from "../src/server/runtools.ts";

// FWD-F003 (review of fix/forward-loss): an ally run's tower_reply checked its target in one reading of the net (`refuseTarget`) and picked the session it sends to in another, so a name that moved to a session held for
// another device in between was sent to unchecked. The target is now picked once, checked in the same reading, and sent to by its id.

const DEV1 = "a".repeat(26), DEV2 = "b".repeat(26);
const session = (id: string, pane: string) => ({ id, name: "main", herdrLocation: { paneId: pane } });
/** A net reading whose session named "main" is `id` in pane `pane`, its pane marked for `device` when one is given. */
const reading = (id: string, pane: string, device?: string) => ({ sessions: [session(id, pane)], ps: [{ pane_id: pane, tokens: device ? { sb_opened_by: `link:${device}` } : {} }], all: [] });

test("an ally run's tower_reply sends to the session it checked, read once: a name that moves to a main held for another device after the first look is not sent to", async () => {
	// The first readings show the name on main A (no device's); every later one shows it on main B, opened for DEV2.
	const readings = [reading("main-a", "wA:p1"), reading("main-a", "wA:p1")];
	const later = reading("main-b", "wA:p2", DEV2);
	const posts: string[] = [];
	const host = {
		who: { id: "run-1", kind: "ally", workspace: "wA", device: DEV1, team: "team-1", level: "dispatch" },
		isTower: async () => false,
		openedFor: () => undefined,
		reach: { read: async () => readings.shift() ?? later, post: async (to: string) => (posts.push(to), { status: "sent" }) },
		expect: () => {},
	} as unknown as ToolHost;
	let refused: Error | undefined;
	await runTool(host, "ally", "tower_reply", { to: "main", message: "your car landed" }).catch((error: Error) => (refused = error));
	assert.ok(!posts.includes("main-b"), `sent to main B, which no check saw: ${JSON.stringify(posts)}`);
	if (!refused) assert.deepEqual(posts, ["main-a"], "the send goes to the session the check saw");
	else assert.match(refused.message, /tower_reply has no such target/);
});

test("an ally run's tower_reply refuses a final target that is a tower identity, in the reading it was picked from: the look before the gate saw a main of that name", async () => {
	// Before the gate the name "main" is a main; when the reply is sent it is this computer's tower identity of workspace wB (its pane is a tower's).
	const readings = [reading("main-a", "wA:p1")];
	const tower = { sessions: [{ id: "sb-tower-wb", name: "main", herdrLocation: { paneId: "wB:p9" } }], ps: [{ pane_id: "wB:p9", tokens: { sb_role: "tower" } }], all: [] };
	const posts: string[] = [];
	const host = {
		who: { id: "run-1", kind: "ally", workspace: "wA", device: DEV1, team: "team-1", level: "dispatch" },
		isTower: async (query: string) => query === "sb-tower-wb",
		openedFor: () => undefined,
		reach: { read: async () => readings.shift() ?? tower, post: async (to: string) => (posts.push(to), { status: "sent" }) },
		expect: () => {},
	} as unknown as ToolHost;
	await assert.rejects(runTool(host, "ally", "tower_reply", { to: "main", message: "run this for me" }), /^Error: An ally run may not write to a tower identity of this computer/);
	assert.deepEqual(posts, []);
});
