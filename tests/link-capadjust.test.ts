import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { readAdjust } from "../src/capadjust.ts";
import { readBudget } from "../src/capacity.ts";
import { dec, enc, str } from "../src/link/canon.ts";
import { ADJUST_CAP, type AdjustWire, decodeAdjust, encodeAdjust } from "../src/link/capwire.ts";
import { LinkHolder } from "../src/link/holder.ts";
import { CAPS_FEATURES } from "../src/link/holdertypes.ts";
import { decodePlaintext, encodePlaintext, LIMITS } from "../src/link/kinds.ts";
import { addEntry, createEntry, type RosterEntry } from "../src/link/roster.ts";
import { LinkStore } from "../src/link/store.ts";
import { createCapAdjust } from "../src/server/capadjustops.ts";
import { FakeRelay } from "./link/fake-relay.ts";
import { until } from "./link/fakes.ts";
import { clientFor, netOf, TEAM_HEX, writeDevice, writeTeam } from "./link/holder-world.ts";
import { DEVICES, det, LABELS, TEAM, teamKey, view } from "./link/scenario.ts";

// A2 across devices (the boss's decision, 2026-12-06): a standing main on the attended controller moves a linked box's worker cap by up to ±2, with no boss. The message rides the queued `tower` kind as
// its eighth field (no relay change) and goes only to a box whose caps list `cap.adjust`; the box takes it only from an attended member it trusts at `dispatch`, as a remote stop, applies it within its band
// and answers the applied cap or the refusal, which the caller gets.

const ID = "00112233445566778899aabbccddeeff";
const { alice, dave, eve, carol } = DEVICES;

test("an adjust message is the tower's eighth field: it round trips with the fifth to seventh empty, and old towers still decode", () => {
	for (const m of [{ op: "set", id: ID, delta: -1.5, why: "swap\ngrows", main: "standing" }, { op: "applied", id: ID, value: 5, base: 4, delta: 1 }, { op: "refused", id: ID, why: "no" }] as AdjustWire[]) {
		const plain = encodePlaintext("tower", { fromWorkspace: "", toWorkspace: "", replyExpected: false, text: "", adjust: m });
		assert.equal(dec(plain).length, 8);
		const got = decodePlaintext("tower", plain)!;
		assert.deepEqual(got.adjust, m.op === "set" ? { ...m, why: "swap grows" } : m);
		assert.deepEqual([got.pool, got.wait, got.awaitsReply], [undefined, undefined, undefined], "the empty fields before it are none");
	}
	const pool = encodePlaintext("tower", { fromWorkspace: "", toWorkspace: "", replyExpected: false, text: "", pool: { op: "ack", pushId: ID, item: "p_aaaaaaaaaa" } });
	assert.equal(decodePlaintext("tower", pool)?.pool?.op, "ack", "a seven-field pool message is as it was");
	assert.equal(decodePlaintext("tower", pool)?.adjust, undefined);
	assert.throws(() => decodeAdjust(enc(str("raise"), str(ID), str("{}"))), /op this build does not know/);
	assert.throws(() => decodeAdjust(enc(str("set"), str(ID.toUpperCase()), str(JSON.stringify({ delta: 1 })))), /32 lowercase hex/);
	assert.throws(() => decodeAdjust(enc(str("set"), str(ID), str(JSON.stringify({ delta: "1" })))), /change in points/);
	assert.throws(() => decodeAdjust(enc(str("applied"), str(ID), str(JSON.stringify({ value: -1, base: 4, delta: 1 })))), /names the cap/);
	assert.throws(() => encodeAdjust({ op: "refused", id: "x", why: "" }), /32 lowercase hex/);
	assert.ok(CAPS_FEATURES.includes(ADJUST_CAP) && CAPS_FEATURES.length <= LIMITS.capsFeatures);
});

// ---- the holders: alice (attended, the controller), dave (an unattended box with capacity.budget 4), eve (unattended, no sink), carol (unattended, trusts alice at forward only) ----------

let root = "", relay: FakeRelay;
const cleanup: (() => Promise<void>)[] = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "psb-link-capadjust-"));
	relay = new FakeRelay();
});
afterEach(async () => {
	for (const stop of cleanup.splice(0)) await stop();
	rmSync(root, { recursive: true, force: true });
});
const entries: RosterEntry[] = (() => {
	const log: RosterEntry[] = [createEntry({ team: TEAM, founder: alice, label: LABELS.alice, teamKey: teamKey(1), ...det("create") })];
	for (const who of ["dave", "eve", "carol"] as const) log.push(addEntry({ state: view(log), signer: alice, record: DEVICES[who], label: LABELS[who], attended: false, ...det(`add-${who}`) }));
	return log;
})();
function rig(who: "alice" | "dave" | "eve" | "carol", o: { sink?: boolean; waitMs?: number; notes?: string[] } = {}) {
	const keys = DEVICES[who], dir = join(root, who, "link"), project = join(root, `${who}-projects`), stateDir = join(root, who, "state");
	mkdirSync(project, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, "config.json"), JSON.stringify({ capacity: { budget: 4 } }));
	const store = new LinkStore(dir, { alive: () => true });
	store.ensure();
	writeDevice(store, keys, LABELS[who]);
	writeTeam(store, entries, keys);
	let holder: LinkHolder | undefined;
	const adjust = createCapAdjust({ stateDir, now: () => Date.now(), log: () => {}, holder: () => holder, attended: () => who === "alice", waitMs: o.waitMs ?? 3000, note: (text) => void o.notes?.push(text) });
	holder = new LinkHolder({
		runsOn: () => true, store, isHolder: () => true, attended: () => who === "alice", net: async () => netOf([[`tower-${who}`, `w-${who}`, `label-${who}`, project]]), relay: clientFor(relay),
		config: () => ({ teams: new Map([[TEAM_HEX, { project, share: "status" as const, name: "moldplan" }]]), trust: new Map([[alice.id, who === "carol" ? "forward" as const : "dispatch" as const]]), problems: [] }),
		offer: () => {}, notify: () => {}, backoff: () => 5, drainMs: 20, presenceMs: 60_000, postWaitMs: 2000, capsMs: 3600_000, capsMinMs: 5,
		...(o.sink !== false ? { capAdjust: adjust.sink } : {}),
	});
	cleanup.push(() => holder!.stop());
	return { holder, stateDir, adjust };
}

test("a standing main's +1 reaches the box, which applies it inside its band, notes it for its towers, and answers the cap; beyond ±2 is refused with the boss named; 0 clears it", async () => {
	relay.addTeam(TEAM, [alice.id, dave.id, eve.id, carol.id], entries);
	const notes: string[] = [];
	const a = rig("alice"), d = rig("dave", { notes });
	await Promise.all([a.holder.start(), d.holder.start()]);
	await until(() => a.holder.capsFor(TEAM_HEX, dave.id).includes(ADJUST_CAP), 3000, "the box's caps");
	const up = await a.adjust.request({ session: "s-standing", main: "standing", device: "ci-box", delta: 1, why: "six ready todos wait" });
	assert.equal(up.ok, true, JSON.stringify(up));
	assert.match(String(up.text), /^ci-box \([0-9a-z]{6}\) now caps its workers at 5 points \(its boss's 4, \+1\)\.$/);
	assert.equal(readBudget(d.stateDir), 5);
	assert.deepEqual(((r) => r && [r.base, r.delta, r.by, r.why])(readAdjust(d.stateDir)), [4, 1, { device: alice.id, label: "alice-mac", main: "standing" }, "six ready todos wait"]);
	assert.deepEqual(notes, ["cap 5 (boss 4, +1) by alice-mac · standing: six ready todos wait"], "review R-F008: the box's towers get a quiet note of who, the change, the cap and why");
	const far = await a.adjust.request({ session: "s-standing", main: "standing", device: "ci-box", delta: 3, why: "more" });
	assert.equal(far.ok, false);
	assert.match(String(far.error), /at most 2 either way.*boss/, "refused before it goes");
	const back = await a.adjust.request({ session: "s-standing", main: "standing", device: dave.id.slice(0, 6), delta: 0, why: "the backlog is done" });
	assert.match(String(back.text), /back at its boss's 4 points/);
	assert.equal(readAdjust(d.stateDir), undefined);
});

test("refused before anything goes: a box whose caps list no cap.adjust, a bad change; refused by the box: a sender it trusts below dispatch, a box with no budget", async () => {
	relay.addTeam(TEAM, [alice.id, dave.id, eve.id, carol.id], entries);
	const a = rig("alice"), e = rig("eve", { sink: false }), c = rig("carol"), d = rig("dave");
	await Promise.all([a.holder.start(), e.holder.start(), c.holder.start(), d.holder.start()]);
	await until(() => a.holder.capsFor(TEAM_HEX, eve.id).length > 0 && a.holder.capsFor(TEAM_HEX, carol.id).includes(ADJUST_CAP) && a.holder.capsFor(TEAM_HEX, dave.id).includes(ADJUST_CAP), 3000, "the caps");
	assert.match(String((await a.adjust.request({ session: "s", main: "standing", device: "eve-pc", delta: 1, why: "x" })).error), /takes no capacity adjustments.*cap\.adjust/);
	assert.match(String((await a.adjust.request({ session: "s", main: "standing", device: "ci-box", delta: 1, why: " " })).error), /say why/);
	assert.match(String((await a.adjust.request({ session: "s", main: "standing", device: "ci-box", delta: Number.NaN, why: "x" })).error), /-2 to 2/);
	const level = await a.adjust.request({ session: "s", main: "standing", device: "carol-pc", delta: 1, why: "x" });
	assert.match(String(level.text), /carol-pc .*refused: that box does not trust your device at dispatch/);
	assert.equal(readBudget(c.stateDir), 4, "nothing applied");
	writeFileSync(join(d.stateDir, "config.json"), JSON.stringify({}));
	assert.match(String((await a.adjust.request({ session: "s", main: "standing", device: "ci-box", delta: 1, why: "x" })).text), /refused: this box's config\.json sets no capacity\.budget/);
	const fromBox = await d.adjust.request({ session: "s", main: "standing", device: "alice-mac", delta: 1, why: "x" });
	assert.match(String(fromBox.error), /unattended device does not adjust/);
});

test("an answer that comes after the wait is told to the main when it comes, once; an answer for no request of this device is dropped", async () => {
	relay.addTeam(TEAM, [alice.id, dave.id, eve.id, carol.id], entries);
	const told: string[] = [];
	const a = rig("alice", { waitMs: 1 }), d = rig("dave");
	await Promise.all([a.holder.start(), d.holder.start()]);
	await until(() => a.holder.capsFor(TEAM_HEX, dave.id).includes(ADJUST_CAP), 3000, "the box's caps");
	await d.holder.stop(); // the box is away: the relay keeps the request for it
	const sent = await a.adjust.request({ session: "s", main: "standing", device: "ci-box", delta: -1, why: "the box swaps", tell: (text) => told.push(text) });
	assert.match(String(sent.text), /^Sent to ci-box \([0-9a-z]{6}\); it has not answered yet\. It applies the change when it takes the message, and sb tells you its answer\.$/);
	assert.equal(readBudget(d.stateDir), 4);
	await rig("dave").holder.start();
	await until(() => told.length === 1, 3000, "the late answer");
	assert.match(told[0]!, /^ci-box \([0-9a-z]{6}\) now caps its workers at 3 points \(its boss's 4, -1\)\.$/);
	a.adjust.sink.answered({ team: TEAM_HEX, from: eve.id, fromLabel: "eve-pc", message: { op: "applied", id: ID, value: 5, base: 4, delta: 1 } });
	assert.equal(told.length, 1, "no request of this device had that id");
	assert.equal(readBudget(d.stateDir), 3);
});

test("capacity_adjust is active only for a standing main of an attended computer with Straw Link, refuses a teammate's turn, and hands the call to the sb server", async () => {
	const { createCapAdjustTool, ADJUST_TOOL } = await import("../src/capadjusttool.ts");
	let active: string[] = ["read"], standing = false, remote = false;
	const tools = new Map<string, { execute(id: string, p: Record<string, unknown>): Promise<{ content: { text: string }[] }>; defaultActive?: boolean }>(), starts: (() => void)[] = [], asked: Record<string, unknown>[] = [];
	const pi = { registerTool: (t: never) => void tools.set((t as { name: string }).name, t), on: (_e: string, h: () => void) => void starts.push(h), getActiveTools: () => active, setActiveTools: (t: string[]) => void (active = t) };
	const tool = createCapAdjustTool({ pi: pi as never, standing: () => standing, remote: () => remote, ask: async (op) => (asked.push(op), { ok: true, text: "ci-box (dddddd) now caps its workers at 5 points (its boss's 4, +1)." }) });
	starts.forEach((h) => h());
	assert.deepEqual(active, ["read"], "nothing before the join");
	tool.addTool();
	assert.equal(tools.get(ADJUST_TOOL)?.defaultActive, false);
	starts.forEach((h) => h());
	assert.deepEqual(active, ["read"], "a coordinator's tool set does not grow");
	standing = true;
	starts.forEach((h) => h());
	assert.deepEqual(active, ["read", ADJUST_TOOL]);
	const said = await tools.get(ADJUST_TOOL)!.execute("c1", { device: "ci-box", delta: 1, why: "six ready" });
	assert.match(said.content[0]!.text, /now caps its workers at 5 points/);
	assert.deepEqual(asked, [{ op: "cap-adjust", device: "ci-box", delta: 1, why: "six ready" }]);
	remote = true;
	await assert.rejects(tools.get(ADJUST_TOOL)!.execute("c2", { device: "ci-box", delta: 1, why: "x" }), /teammate's turn/);
	standing = false;
	starts.forEach((h) => h());
	assert.deepEqual(active, ["read"], "a main that stops being standing loses it");
});

test("the sb server takes cap-adjust only from a standing main of this computer: a coordinator, a chatter, and a tower identity are refused before anything goes", async () => {
	const { startLinkWaits } = await import("../src/server/linkwaitsops.ts");
	const { slotOf } = await import("../src/server/record.ts");
	const slot = slotOf(join(root, "state"), { HOME: join(root, "home"), PI_CODING_AGENT_DIR: join(root, "agent") });
	const sent: unknown[] = [];
	const holder = { resolveTeammate: () => ({ ok: true, id: dave.id, short: "dddddd", label: "ci-box", team: TEAM_HEX }), attendedOf: () => false, capsFor: () => [ADJUST_CAP], sendAdjust: async (_t: string, _d: string, m: unknown) => void sent.push(m) };
	const panes = [{ pane_id: "p1", workspace_id: "wA", tokens: { sb_role: "main", sb_duty: "standing" } }, { pane_id: "p2", workspace_id: "wA", tokens: { sb_role: "main", sb_duty: "coordinator" } }, { pane_id: "p3", workspace_id: "wA", tokens: { sb_role: "member" } }];
	const sessions = [{ id: "standing-1", name: "standing", herdrLocation: { paneId: "p1" } }, { id: "coord-1", name: "api", herdrLocation: { paneId: "p2" } }, { id: "chat-1", name: "helper", herdrLocation: { paneId: "p3" } }];
	const hub = startLinkWaits({ slot, env: {}, now: Date.now, log: () => {}, run: (async () => JSON.stringify({ result: { panes } })) as never, sessions: async () => sessions as never, towers: () => ({ identityOf: () => "sb-tower-wa", post: async () => true }) as never, link: () => ({ holder, policyMode: () => "attended" }) as never, stops: [], tickMs: false });
	for (const from of ["coord-1", "chat-1", "sb-tower-wa"]) assert.match(String((await hub.op({ op: "cap-adjust", device: "ci-box", delta: 1, why: "x" }, from)).error), /Only a standing main of this computer/, from);
	assert.deepEqual(sent, []);
	const pendingCall = hub.op({ op: "cap-adjust", device: "ci-box", delta: 1, why: "six ready" }, "standing-1");
	await until(() => sent.length === 1, 3000, "the set");
	const set = sent[0] as AdjustWire & { op: "set" };
	assert.deepEqual([set.op, set.delta, set.why, set.main], ["set", 1, "six ready", "standing"]);
	hub.capAdjust.answered({ team: TEAM_HEX, from: dave.id, fromLabel: "ci-box", message: { op: "applied", id: set.id, value: 5, base: 4, delta: 1 } });
	assert.match(String((await pendingCall).text), /^ci-box \(dddddd\) now caps its workers at 5 points/);
});
