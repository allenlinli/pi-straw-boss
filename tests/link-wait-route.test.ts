import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { MainStatus } from "../src/link/kinds.ts";
import { callTowerTool } from "../src/link/waitcall.ts";
import { startLinkWaits } from "../src/server/linkwaitsops.ts";
import { slotOf, type Slot } from "../src/server/record.ts";
import { standingReach } from "../src/server/waitreach.ts";

// Where a link wait lands when nobody is told (field 2026-12-05: four waits from the Mac to unattended box 1 named no owner; box 1 had no live standing main in that workspace, so each became a card on its boss list,
// which nobody on an unattended box sees; the ack said `told`, the Mac said "told to a main there", and nothing moved for two hours).

let root = "", slot: Slot;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "psb-link-wait-route-"));
	slot = slotOf(join(root, "state"), { HOME: join(root, "home"), PI_CODING_AGENT_DIR: join(root, "agent") });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const BOX = "n2knna6dkfud5sura2vst4gsee", KINDS = ["tower.wait", "unit-status.kind"];
const main = (name: string, kind?: string, state = "idle"): MainStatus => ({ handle: "0123456789abcdef", unit: "u", name, state, by: "x", stopping: false, ...(kind ? { kind } : {}) });

test("raise: a wait with no owner is refused when the device's fresh status lists its mains with kinds and none is standing; the refusal names them and says to set owner", () => {
	const r = standingReach("box 1", { mains: [main("ticket coordinator", "coordinator"), main("docs", undefined, "working")] }, KINDS);
	assert.ok(r && "refuse" in r);
	assert.match(r.refuse, /^box 1 lists no live standing main, so a wait that names no owner would go onto its boss list, where no main is told\. Set waitsOn\.owner to the main there that should take it: ticket coordinator \(coordinator, idle\), docs \(working\)\.$/);
	assert.equal(standingReach("box 1", { mains: [main("watch", "standing"), main("c", "coordinator")] }, KINDS), undefined, "a standing main is there");
	for (const [seen, caps, why] of [[undefined, KINDS, "it sent no unit status lately"], [{ mains: [main("c", "coordinator")], stale: true as const }, KINDS, "its last unit status is stale"], [{ mains: [] }, KINDS, "its unit status lists no mains this computer may see"], [{ mains: [main("c")] }, ["tower.wait"], "its build does not say each main's kind"]] as const) {
		const w = standingReach("box 1", seen, caps);
		assert.ok(w && "warn" in w, why);
		assert.ok(w.warn.includes(`(${why})`) && /Name an owner \(waitsOn\.owner\)/.test(w.warn), w.warn);
	}
});

test("raise: device-resolve with owner \"\" checks an unattended device's status; an owner, an older session (no owner field), or an attended device passes as before", async () => {
	const units: { team: string; device: string; mains?: MainStatus[]; stale?: true }[] = [{ team: "t1", device: BOX, mains: [main("ticket coordinator", "coordinator")] }];
	let attended: boolean | undefined = false;
	const holder = { resolveTeammate: () => ({ ok: true, id: BOX, short: "n2knna", label: "box 1", team: "t1" }), unitsSeen: () => units, capsFor: () => KINDS, attendedOf: () => attended };
	const hub = startLinkWaits({ slot, env: {}, now: Date.now, log: () => {}, run: (async () => JSON.stringify({ result: { panes: [] } })) as never, sessions: async () => [], towers: () => undefined, link: () => ({ holder }) as never, stops: [], tickMs: false });
	const resolve = (extra: Record<string, unknown>) => hub.op({ op: "device-resolve", device: "box 1", raise: true, ...extra }, "main-1");
	const refused = await resolve({ owner: "" });
	assert.equal(refused.ok, false);
	assert.match(String(refused.error), /lists no live standing main.*Set waitsOn\.owner.*ticket coordinator \(coordinator, idle\)/);
	assert.deepEqual([(await resolve({ owner: "ticket coordinator" })).ok, (await resolve({})).ok], [true, true], "an owner, or a session that sends none");
	units[0]!.mains!.push(main("watch", "standing"));
	assert.deepEqual(await resolve({ owner: "" }), { ok: true, id: BOX, short: "n2knna", label: "box 1", team: "t1" }, "a standing main: no warning");
	units.splice(0);
	const warned = await resolve({ owner: "" });
	assert.equal(warned.ok, true);
	assert.match(String(warned.warning), /sb cannot tell whether box 1 has a live standing main \(it sent no unit status lately\)/);
	attended = true;
	assert.equal((await resolve({ owner: "" })).warning, undefined, "an attended device's boss sees its list");
});

test("raise: call_tower waitsOn sends owner \"\" when it names none, and the server's warning stays in the result", async () => {
	const ops: Record<string, unknown>[] = [];
	let body: ((p: Record<string, unknown>) => Promise<{ text: string }>) | undefined;
	callTowerTool(((_n: string, _d: string, _p: unknown, b: typeof body) => void (body = b)) as never, false, (async () => ({ text: "Sent to the tower of Alpha.", details: {} })) as never,
		{ waitOp: async (op: Record<string, unknown>) => (ops.push(op), { ok: true, id: BOX, short: "n2knna", label: "box 1", team: "t1", warning: "sb cannot tell whether box 1 has a live standing main." }) } as never);
	const done = await body!({ message: "m", why: "blocked", waitsOn: { device: "box 1", what: "merge" } });
	assert.equal(ops[0]!.owner, "");
	assert.match(done.text, /you hear each step\. sb cannot tell whether box 1 has a live standing main\.$/);
});
