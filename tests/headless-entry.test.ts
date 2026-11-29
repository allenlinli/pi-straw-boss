import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { endTry, openAsk, openAsks, readAsks, unconfirmedOf } from "../src/server/headasks.ts";
import { callControl } from "../src/server/socket.ts";
import { readRun } from "../src/server/towerrunstore.ts";
import { purgeQueues, readQueue, readService, towerDir } from "../src/server/towerstore.ts";
import { fakeClock } from "./fake-clock.ts";
import { type Running, until } from "./server-world.ts";
import { type FakeKid, TowerWorld } from "./tower-world.ts";

// The entry under headless runs (docs/specs/2026-11-23-f-entry.md §6, the boss's minimum; docs/specs/2026-11-23-lite-b2-d-e-f.md §4.8 test 2): a service needs no tab, a viewer tab is typed into once with `exec`,
// the head parks a notice to a workspace nobody is in, `@<workspace>` goes straight to that tower, and a run's dialog is answered from a viewer only. Red on 0.84.0: ensure-tower always made a tab and a standing
// pane it types into again after every run, the head's forward opened a tower and a run, and `head-event` had no `to`.

let world: TowerWorld;
beforeEach(() => {
	world = new TowerWorld();
	world.setFlag(true, undefined, true);
	world.env.LANG = "en_US.UTF-8";
});
afterEach(() => world.close());

type Reply = Record<string, unknown> & { ok: boolean; error?: string };
const ask = (r: Running, cmd: Record<string, unknown>) => callControl(r.handle.endpoint, world.record()!.secret, cmd as { cmd: string }).then((x) => x.reply as Reply);
const started = async () => {
	const s = await world.start();
	await s.handle.ready;
	return s;
};
const kid = async (n = 1): Promise<FakeKid> => {
	await until(() => world.kids.size >= n, `headless run ${n} to spawn`);
	return [...world.kids.values()][n - 1]!;
};
const claim = async (s: Running, k: FakeKid) => {
	const got = await ask(s, { cmd: "claim", runId: k.run, pane: "", pid: k.pid, nonce: k.nonce, liveBrief: true });
	assert.equal(got.ok, true, JSON.stringify(got));
	return String(got.token);
};
test("a pre-claim exit records the child's claim failure", async () => {
	const s = await started();
	await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false });
	await ask(s, { cmd: "tower-event", workspace: "wA", text: "hello" });
	const k = await kid();
	writeFileSync(k.env.STRAW_BOSS_CLAIM_LOG!, "after 15000 ms: server unavailable");
	k.exit(0);
	await until(() => !!readRun(world.slot, "wA", k.run)?.endedAt, "run recorded");
	assert.equal(readRun(world.slot, "wA", k.run)?.detail, "exited before claiming: after 15000 ms: server unavailable");
});
test("only the first consecutive exit before claim is free", async () => {
	const s = await started();
	await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false });
	await ask(s, { cmd: "tower-event", workspace: "wA", text: "hello" });
	for (const [n, count] of [[1, 0], [2, 1], [3, 2]] as const) {
		(await kid(n)).exit(0);
		await kid(n + 1);
		assert.equal(world.expose!.runs.status("wA")?.crashes ?? 0, count);
	}
});
test("with auto off the head and live workspace main hear the hold and successful recovery once", async () => {
	const s = await started(), head = await world.expose!.head.ensure();
	await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false });
	world.herdr.addTab("wA:t8", "main", "wA:p8", "pi");
	world.herdr.pane("wA:p8").tokens.sb_role = "main";
	world.sessions.push({ id: "main-1", name: "main", herdrLocation: { status: "ok", workspace: { id: "wA", label: "Alpha" }, tab: { id: "wA:t8", label: "main" }, paneId: "wA:p8" } });
	await ask(s, { cmd: "tower-event", workspace: "wA", text: "hello" });
	for (let i = 1; i <= 3; i++) { const k = await kid(i); await claim(s, k); k.exit(1); }
	await until(() => world.expose!.runs.status("wA")?.state === "held", "hold");
	const headLines = () => readQueue(world.slot, head.workspace).filter(e => e.messageId?.startsWith("tower-health:"));
	const mainLines = () => world.client("sb-tower-wa")!.frames.map(f => f.payload as {to?: string; key?: string; state?: string}).filter(f => f?.to === "main-1" && f.key?.startsWith("tower-health:"));
	await until(() => headLines().length === 1 && mainLines().length === 1, "both hold notices");
	await ask(s, { cmd: "tower-retry", workspace: "wA" });
	const next = () => [...world.kids.values()].find(k => !k.exited && readRun(world.slot, "wA", k.run));
	await until(() => !!next(), "retry");
	const k = next()!, token = await claim(s, k);
	const event = (await ask(s, { cmd: "run-poll", token, idle: true })).event as { id: string };
	assert.equal((await ask(s, { cmd: "run-taken", token, id: event.id })).ok, true);
	const done = await ask(s, { cmd: "run-done", token, note: "healthy" });
	assert.equal(done.ok, true, JSON.stringify(done));
	k.exit();
	await until(() => mainLines().length === 2 && headLines().length === 2, "both recovery notices");
	assert.deepEqual(mainLines().map(f => f.state), ["held", "recovered"]);
});
const typed = () => world.herdr.typed.map((t) => t.text);

test("ensure-tower with no view makes the service with no tab; with view it makes one tab and types into it once, with exec, and never again after the viewer polled", async () => {
	const s = await started();
	const plain = await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false });
	assert.equal(plain.ok, true, JSON.stringify(plain));
	assert.equal(plain.pane, "");
	assert.deepEqual(world.herdr.commands("tab", "create"), [], "no tab for the service");
	assert.equal(readService(world.slot, "wA")!.pane, "");
	const viewed = await ask(s, { cmd: "ensure-tower", workspace: "wA", view: true });
	assert.equal(viewed.ok, true, JSON.stringify(viewed));
	assert.equal(world.herdr.commands("tab", "create").length, 1, "one viewer tab");
	assert.ok(world.herdr.moves.some((m) => m.tab_id === viewed.tab && m.insert_index === 0), "the viewer tab is moved first");
	await until(() => typed().length >= 1, "the one typing");
	assert.match(typed()[0]!, /^exec node ".*" prompt --workspace wA --state-dir /, "the viewer replaces the shell");
	// The viewer polls: from now on the server types into that pane at no look, Retry, or run end.
	assert.equal((await ask(s, { cmd: "prompt-poll", workspace: "wA", pid: 4242 })).ok, true);
	await ask(s, { cmd: "tower-retry", workspace: "wA" });
	assert.equal((await ask(s, { cmd: "tower-event", workspace: "wA", text: "hello", present: true })).ok, true);
	const k = await kid();
	await claim(s, k);
	k.exit(1);
	await new Promise((r) => setTimeout(r, 400));
	assert.equal(typed().length, 1, "typed exactly once");
	assert.deepEqual(world.herdr.commands("agent", "start"), [], "no pi in any pane");
});

test("a viewer that ended (its pane closed) leaves the service standing with no tab; a session's ensure-tower on an attended device asks for a viewer, an unattended one does not", async () => {
	const s = await started();
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	assert.equal(world.herdr.commands("tab", "create").length, 1, "attended: a promotion's open gets a viewer (FE-2)");
	const pane = readService(world.slot, "wA")!.pane;
	world.herdr.panes = world.herdr.panes.filter((p) => p.pane_id !== pane);
	await until(() => readService(world.slot, "wA")?.pane === "", "the service to go on with no tab");
	assert.ok(world.expose!.identityOf("wA"), "the tower is still served");
});

test("an unattended device's ensure-tower makes no viewer tab", async () => {
	world.unattended = () => true;
	const s = await started();
	assert.equal((await ask(s, { cmd: "ensure-tower", workspace: "wA" })).ok, true);
	assert.deepEqual(world.herdr.commands("tab", "create"), []);
});

test("@<workspace> from a viewer is the boss's words at that tower (head-event with to): by id or label, a sub workspace to its parent; a shared label, the head's workspace, and an unknown name are refused", async () => {
	world.herdr.workspaces.push({ workspace_id: "wC", label: "Beta", tokens: {} });
	const s = await started();
	const head = await world.expose!.head.ensure();
	const byLabel = await ask(s, { cmd: "head-event", to: "Alpha", text: "MP-5383 卡在哪？", door: "pane" });
	assert.equal(byLabel.ok, true, JSON.stringify(byLabel));
	assert.equal(byLabel.workspace, "wA");
	const queued = readQueue(world.slot, "wA");
	assert.equal(queued.length, 1);
	assert.equal(queued[0]!.kind, "boss");
	assert.equal(queued[0]!.door, "pane");
	assert.equal(readQueue(world.slot, head.workspace).length, 0, "the head's queue sees nothing of it");
	assert.equal(readAsks(world.slot, Date.now()).length, 0, "and opens no ask");
	assert.equal((await ask(s, { cmd: "head-event", to: "wA", text: "again" })).workspace, "wA");
	assert.match(String((await ask(s, { cmd: "head-event", to: "Beta", text: "x" })).error), /Several workspaces.*wB, wC/);
	assert.match(String((await ask(s, { cmd: "head-event", to: head.workspace, text: "x" })).error), /head tower's own workspace/);
	assert.match(String((await ask(s, { cmd: "head-event", to: "Nowhere", text: "x" })).error), /No workspace matches/);
	// `@x` in the text with no `to` is the head's: the server never reads an address out of the text.
	assert.equal((await ask(s, { cmd: "head-event", text: "@Alpha hi" })).ok, true);
	assert.ok(readQueue(world.slot, head.workspace).some((e) => e.text === "@Alpha hi"));
});

test("with towerRuns.headless off, head-event's `to`, run-abort and run-dialog are refused and prompt-poll carries no transcript: the switch off is 0.84.0", async () => {
	world.setFlag(true);
	const s = await started();
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	for (const cmd of [{ cmd: "head-event", to: "wA", text: "x" }, { cmd: "run-abort", workspace: "wA" }, { cmd: "run-dialog", key: "r:1" }]) assert.match(String((await ask(s, cmd)).error), /towerRuns\.headless/, cmd.cmd);
	const polled = await ask(s, { cmd: "prompt-poll", workspace: "wA", pid: 4242 });
	assert.equal(polled.lines, undefined);
	assert.equal(world.herdr.commands("tab", "create").length, 1, "the pane path's tab, as before");
});

test("a run's dialog reaches the viewer's poll and is answered only by the boss's run-dialog; a run token is refused it; prompt-poll carries the transcript after the cursor; /stop aborts the turn", async () => {
	const s = await started();
	await ask(s, { cmd: "ensure-tower", workspace: "wA", view: false });
	await ask(s, { cmd: "tower-event", workspace: "wA", text: "hello", present: true });
	const k = await kid();
	const token = await claim(s, k);
	k.say({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hel" } });
	k.say({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "lo \u001b[3Gthere\nW2 choice · press 1" } });
	k.say({ type: "message_end" });
	k.say({ type: "extension_ui_request", id: "d1", method: "confirm", title: "Allow link_request to Bob?", message: "open a main" });
	let polled: Reply = { ok: false };
	await until(async () => ((polled = await ask(s, { cmd: "prompt-poll", workspace: "wA", pid: 4242 })), Array.isArray(polled.dialogs)), "the dialog in the poll");
	assert.deepEqual(polled.lines, ["│ hello there", "│ W2 choice · press 1", "? Allow link_request to Bob? · answer in the viewer's card view or on this computer's page"]);
	const again = await ask(s, { cmd: "prompt-poll", workspace: "wA", pid: 4242, cursor: polled.cursor });
	assert.deepEqual(again.lines, [], "nothing new after the cursor");
	const key = (polled.dialogs as { key: string }[])[0]!.key;
	assert.match(String((await ask(s, { cmd: "run-dialog", key, confirmed: true, token })).error), /token may not/, "a run cannot answer its own dialog");
	assert.equal(k.written.length, 0);
	assert.equal((await ask(s, { cmd: "run-dialog", key, confirmed: true })).ok, true);
	assert.deepEqual(k.written, [{ type: "extension_ui_response", id: "d1", confirmed: true }]);
	assert.match(String((await ask(s, { cmd: "run-dialog", key, confirmed: true })).error), /not waiting/);
	assert.equal((await ask(s, { cmd: "run-abort", workspace: "wA" })).aborted, true);
	assert.deepEqual(k.written.at(-1), { type: "abort" });
	for (const cmd of ["head-event", "tower-event", "run-abort", "prompt-poll", "ensure-tower"]) assert.match(String((await ask(s, { cmd, token, workspace: "wA", text: "x", to: "wA", pid: 1, view: true })).error), /token may not/, cmd);
});

test("the head parks a notice to a workspace nobody is in: no service, no tab, no run; the ask reads parked; the same text replaces it; the next run there takes it with the boss's event", async () => {
	const s = await started();
	const head = await world.expose!.head.ensure();
	assert.equal((await ask(s, { cmd: "tower-event", workspace: head.workspace, text: "sweep", present: true })).ok, true);
	const hk = await kid();
	const token = await claim(s, hk);
	const e = (await ask(s, { cmd: "run-poll", token, idle: true })).event as { id: string };
	await ask(s, { cmd: "run-taken", token, id: e.id });
	// A tool call in this turn names no boss event as its starter, so it carries no relay: a notice.
	const parked = await ask(s, { cmd: "run-tool", token, tool: "tower_send", args: { workspace: "Beta", message: "dirty worktree left", reply: false } });
	assert.equal(parked.ok, true, JSON.stringify(parked));
	assert.match(String(parked.text), /^parked at Beta as ask H1/);
	assert.equal(readService(world.slot, "wB"), undefined, "no service");
	assert.deepEqual(world.herdr.commands("tab", "create").filter((c) => c.includes("wB")), [], "no tab");
	assert.equal(world.kids.size, 1, "no run");
	assert.equal(readAsks(world.slot, Date.now())[0]!.parked !== undefined, true);
	await ask(s, { cmd: "run-tool", token, tool: "tower_send", args: { workspace: "Beta", message: "dirty worktree left", reply: false } });
	const quiet = readQueue(world.slot, "wB");
	assert.equal(quiet.length, 1, "the same text replaces the one parked");
	assert.equal(quiet[0]!.quiet, true);
	// The boss writes there: one run, which takes the boss's words and the parked notice.
	assert.equal((await ask(s, { cmd: "head-event", to: "Beta", text: "what is left?" })).ok, true);
	const bk = await kid(2);
	const bt = await claim(s, bk);
	const first = (await ask(s, { cmd: "run-poll", token: bt, idle: true })).event as { id: string; kind: string; text: string };
	assert.equal(first.kind, "boss");
	await ask(s, { cmd: "run-taken", token: bt, id: first.id });
	const second = (await ask(s, { cmd: "run-poll", token: bt, idle: true })).event as { text: string };
	assert.match(second.text, /^\[parked notice from the head \(no one was here when it came\) · ask H\d\]\ndirty worktree left$/);
	assert.equal(world.kids.size, 2);
});

test("MIDRUN6: the head's notice parked again goes under the ask it was parked under: the copy that waits is replaced, and no ask is left open with nothing that carries it", async () => {
	const s = await started();
	const head = await world.expose!.head.ensure();
	assert.equal((await ask(s, { cmd: "tower-event", workspace: head.workspace, text: "sweep", present: true })).ok, true);
	const token = await claim(s, await kid());
	const e = (await ask(s, { cmd: "run-poll", token, idle: true })).event as { id: string };
	await ask(s, { cmd: "run-taken", token, id: e.id });
	const park = (message: string) => ask(s, { cmd: "run-tool", token, tool: "tower_send", args: { workspace: "Beta", message, reply: false } });
	assert.match(String((await park("dirty worktree left")).text), /^parked at Beta as ask H1/);
	assert.match(String((await park("dirty worktree left")).text), /^parked at Beta as ask H1/, "the same notice again: its ask");
	const open = () => readAsks(world.slot, Date.now()).filter((a) => !a.closed).map((a) => a.id);
	assert.deepEqual(open(), ["H1"]);
	assert.deepEqual(readQueue(world.slot, "wB").map((q) => q.text.split("\n")[0]), ["[parked notice from the head (no one was here when it came) · ask H1]"]);
	assert.match(String((await park("another notice")).text), /^parked at Beta as ask H2/, "another notice: an ask of its own");
	assert.deepEqual(open(), ["H1", "H2"]);
});

/** The head's run, claimed, with a parked notice to Beta as its tool (`supersedes` when given). The tower's clock is the test's, so the asks' 24 hours move only when the test moves them, and so is the runs', so no run idles out meanwhile. */
const headParker = async () => {
	const clock = (world.towerClock = fakeClock());
	world.runClock = fakeClock();
	const s = await started(), head = await world.expose!.head.ensure();
	assert.equal((await ask(s, { cmd: "tower-event", workspace: head.workspace, text: "sweep", present: true })).ok, true);
	const token = await claim(s, await kid());
	const e = (await ask(s, { cmd: "run-poll", token, idle: true })).event as { id: string };
	await ask(s, { cmd: "run-taken", token, id: e.id });
	const park = async (message: string, supersedes?: string) => String((await ask(s, { cmd: "run-tool", token, tool: "tower_send", args: { workspace: "Beta", message, reply: false, ...(supersedes ? { supersedes } : {}) } })).text);
	const copies = () => readQueue(world.slot, "wB").map((q) => q.text.split("\n").slice(0, 2).join(" / "));
	return { clock, park, copies };
};

test("MIDRUN7: a notice parked again with a supersedes it was not parked with is another notice: an ask and a copy of its own, the correction on the ask, and the first ask still carried by its copy", async () => {
	const { park, copies, clock } = await headParker();
	assert.match(await park("stop the deploy"), /^parked at Beta as ask H1/);
	assert.match(await park("deploy after the train"), /^parked at Beta as ask H2/);
	assert.match(await park("deploy after the train"), /^parked at Beta as ask H2/, "the same notice again: its ask");
	assert.match(await park("deploy after the train", "H1"), /^parked at Beta as ask H3/, "the same text now correcting H1: not a retry of H2");
	assert.equal(readAsks(world.slot, clock.now()).find((a) => a.id === "H3")?.supersedes, "H1");
	assert.match(await park("deploy after the train", "H1"), /^parked at Beta as ask H3/, "the correction again: its ask");
	assert.deepEqual(openAsks(world.slot, clock.now()).map((a) => a.id), ["H1", "H2", "H3"]);
	const tag = "[parked notice from the head (no one was here when it came) · ask";
	assert.deepEqual(copies(), [`${tag} H1] / stop the deploy`, `${tag} H2] / deploy after the train`, `${tag} H3] / deploy after the train`], "one copy per ask");
});

test("MIDRUN7: a try a server before this one left under way ends unknown when this one starts: its ask is marked delivery unconfirmed, and a later try that fails for certain does not close it", async () => {
	// The server went with the forward's try under way: what it sent may have reached the tower, and no outcome came back.
	const left = openAsk(world.slot, Date.now(), { workspace: "wB", label: "Beta", first: "deploy after the train", dlv: "0123456789abcdef", attempt: true });
	const done = openAsk(world.slot, Date.now(), { workspace: "wB", label: "Beta", first: "tag the release", dlv: "fedcba9876543210", attempt: true });
	endTry(world.slot, Date.now(), done.id, "sent");
	await started();
	await world.expose!.head.ensure();
	const of = (id: string) => readAsks(world.slot, Date.now()).find((a) => a.id === id)!;
	assert.equal(of(left.id).pending, undefined, "the try a server before left under way is ended");
	assert.equal(unconfirmedOf(of(left.id)), true, "as unknown: its ask says delivery unconfirmed");
	assert.equal(unconfirmedOf(of(done.id)), false, "an ask a try delivered is not marked");
	const again = openAsk(world.slot, Date.now(), { workspace: "wB", label: "Beta", first: "deploy after the train", dlv: "0123456789abcdef", attempt: true });
	assert.equal(again.id, left.id, "the same forward again goes under it");
	assert.equal(endTry(world.slot, Date.now(), again.id, "failed"), false, "a try that fails for certain does not close an ask that may have been delivered");
	assert.deepEqual(openAsks(world.slot, Date.now()).map((a) => a.id), [left.id, done.id]);
});

test("MIDRUN7: the same notice parked again in its 23rd hour keeps its ask open 24 hours from then, as its copy is kept", async () => {
	const { park, copies, clock } = await headParker();
	assert.match(await park("dirty worktree left"), /^parked at Beta as ask H1/);
	// The copy's 24 hours are its file's age (towerstore.ts `purgeQueues`): this one is 23 hours old, as the ask is.
	const dir = join(towerDir(world.slot, "wB"), "queue"), aged = (Date.now() - 23 * 3_600_000) / 1000;
	for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) utimesSync(join(dir, f), aged, aged);
	clock.advance(23 * 3_600_000);
	assert.match(await park("dirty worktree left"), /^parked at Beta as ask H1/);
	clock.advance(2 * 3_600_000);
	assert.deepEqual(openAsks(world.slot, clock.now()).map((a) => a.id), ["H1"], "25 hours after the first park, 2 after the second: the ask is open");
	purgeQueues(world.slot, Date.now() + 2 * 3_600_000);
	assert.deepEqual(copies(), ["[parked notice from the head (no one was here when it came) · ask H1] / dirty worktree left"], "and its copy waits");
});

test("what the boss addressed from the head's viewer comes back there: the run's start, each finished message as one line, its end; and every run's dialog is listed in the head's viewer, its own first", async () => {
	const s = await started();
	const head = await world.expose!.head.ensure();
	assert.equal((await ask(s, { cmd: "head-event", to: "Alpha", text: "MP-5383?", door: "pane" })).ok, true);
	const k = await kid();
	await claim(s, k);
	k.say({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "MP-5383 waits on\nthe review" } });
	k.say({ type: "message_end" });
	k.say({ type: "extension_ui_request", id: "d9", method: "confirm", title: "Allow?" });
	let polled: Reply = { ok: false };
	await until(async () => ((polled = await ask(s, { cmd: "prompt-poll", workspace: head.workspace, pid: 4343 })), Array.isArray(polled.dialogs)), "the head's poll to list the dialog");
	assert.deepEqual(polled.lines, ["↳ Alpha run", "[Alpha] MP-5383 waits on the review"]);
	assert.equal((polled.dialogs as { key: string }[])[0]!.key, `${k.run}:d9`);
	k.exit(0);
	await until(async () => ((polled = await ask(s, { cmd: "prompt-poll", workspace: head.workspace, pid: 4343, cursor: polled.cursor })), (polled.lines as string[]).length > 0), "the end line");
	assert.deepEqual(polled.lines, ["✓ Alpha done"]);
});
