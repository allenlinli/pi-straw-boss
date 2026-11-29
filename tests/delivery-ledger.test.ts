import assert from "node:assert/strict";
import { test } from "node:test";
import { fieldsOf, stamp } from "../src/header.ts";
import { openAsk } from "../src/server/headasks.ts";
import { readRun } from "../src/server/towerrunstore.ts";
import { readQueue } from "../src/server/towerstore.ts";
import { fakeClock } from "./fake-clock.ts";
import { type Running, until } from "./server-world.ts";
import { COORD, type Event, requeueRig, SLIP } from "./requeue-rig.ts";

// The delivery design of docs/specs/2026-11-29-tower-delivery.md, on the paths the third review round found open: a forward whose outcome a restart left unknown is delivered again under the same delivery id, and the receiver keeps
// one copy (MIDRUN-F002, I4); a local run's answer to the head settles the event that carries the ask it names (MIDRUN-F003, I6); and the brief of an ally run's claim shows no message its sender fell below the level of (MIDRUN-F001, I5).

const r = requeueRig();
const { ask, towerClient, withCars, started, claimed, driven, queued } = r;
const DEV = "a".repeat(26);

/** What wA's tower sends to Beta's tower reaches Beta's tower identity, as the broker hands it on: a test world's clients only record their sends. */
const pipeToBeta = () => {
	const client = towerClient(), send = client.send.bind(client);
	client.send = async (to, options) => {
		const got = await send(to, options);
		if (to === "sb-tower-wb") r.world.client("sb-tower-wb")?.incoming({ id: "sb-tower-wa", name: "tower · Alpha" } as never, { id: options.messageId ?? "m", content: { text: options.text } } as never);
		return got;
	};
	return client;
};
/** The copies of slip `id` Beta's tower holds, waiting, taken, or parked. */
const atBeta = (id: string) => [...readQueue(r.world.slot, "wB"), ...readQueue(r.world.slot, "wB", true)].filter((e) => fieldsOf(e.text)?.fwd === id).length;
/** The nth run of wA (Beta's tower wakes runs of its own), claimed, with the events waiting for it taken. */
const claimedA = async (s: Running, n: number) => {
	const mine = () => r.runIds().filter((id) => readRun(r.world.slot, "wA", id));
	await until(() => mine().length >= n && readRun(r.world.slot, "wA", mine()[n - 1]!)?.pid, `wA's run ${n} to start`);
	const id = mine()[n - 1]!, pi = r.world.pis.get(id)!;
	let got: Record<string, unknown> & { ok: boolean } = { ok: false };
	await until(async () => ((got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })), got.ok && !got.wait), "the claim");
	const run = driven(s, id, got);
	return { ...run, events: await run.take() };
};
const restart = async (s: Running) => {
	await s.handle.shutdown(0);
	await s.handle.done;
	r.world.clients.length = 0;
	const next = await r.world.start(withCars());
	await next.handle.ready;
	return next;
};

test("F002 (I4): a forward whose outcome a restart left unknown goes again under the same delivery id after Deliver again, and Beta's tower keeps one copy", async () => {
	const clock = (r.world.runClock = fakeClock());
	r.world.runTimers = { callGrace: 120_000 };
	const s = await started();
	assert.equal((await ask(s, { cmd: "ensure-tower", workspace: "wB" })).ok, true);
	r.world.sessions.push({ id: "sb-tower-wb", name: "tower · Beta" } as never);
	towerClient().incoming(COORD, { id: "m1", content: { text: SLIP } } as never);
	const run = await claimed(s, 1), slip = run.events[0]!.id;
	// The first forward reaches Beta, and its answer never comes back to the run: the call hangs until the server goes.
	const client = pipeToBeta(), send = client.send.bind(client);
	let hung = 0;
	client.send = async (to, options) => {
		const got = await send(to, options);
		if (to === "sb-tower-wb" && fieldsOf(options.text)?.fwd === slip && ++hung === 1) await new Promise(() => {});
		return got;
	};
	void run.tool("tower_send", { workspace: "wB", forward: slip, message: "the slip" }, slip).catch(() => undefined);
	await until(() => hung === 1 && atBeta(slip) === 1, "Beta to hold the slip while the forward's answer is lost");
	const first = fieldsOf(towerClient().sent.find((m) => m.to === "sb-tower-wb" && fieldsOf(m.text)?.fwd === slip)!.text)?.dlv;
	assert.match(String(first), /^[0-9a-f]{16}$/);
	assert.equal((await ask(s, { cmd: "run-release", token: run.token, reason: "new" })).ok, true);
	clock.advance(120_001);
	await until(() => readQueue(r.world.slot, "wA", true).some((e) => e.id === slip), "the slip parked past the grace");
	const s2 = await restart(s);
	assert.equal((await ask(s2, { cmd: "tower-deliver", workspace: "wA", id: slip })).ok, true);
	await until(() => r.world.client("sb-tower-wb"), "Beta's tower to register again");
	pipeToBeta();
	const next = await claimedA(s2, 2);
	assert.deepEqual(next.events.map((e) => e.id), [slip]);
	const again = await next.tool("tower_send", { workspace: "wB", forward: slip, message: "the slip" }, slip);
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.equal(fieldsOf(towerClient().sent.filter((m) => m.to === "sb-tower-wb").at(-1)!.text)?.dlv, first, "the same delivery id: the same slip's forward to the same tower");
	assert.equal(atBeta(slip), 1, "Beta's tower dropped the second copy");
	assert.deepEqual(readRun(r.world.slot, "wA", next.id)!.acted, [slip]);
});

test("F003 (I6): a local run's tower_send {head: true, inReplyTo: A} in the turn of B settles the head's event that carries A, never B", async () => {
	const s = await started();
	// The sessions the broker lists are the clients that are connected, so the head's answer finds the head identity.
	const mains = r.world.sessions, w = r.world;
	Object.defineProperty(w, "sessions", { configurable: true, get: () => [...mains, ...w.clients.filter((c) => c.registered && c.connected).map((c) => {
		const p = w.herdr.panes.find((x) => x.pane_id === c.registered!.herdrPaneId), ws = w.herdr.workspaces.find((x) => x.workspace_id === p?.workspace_id), tab = w.herdr.tabs.find((x) => x.tab_id === p?.tab_id);
		return { id: c.sessionId, name: c.registered!.name, herdrLocation: { status: "ok", workspace: { id: ws?.workspace_id, label: ws?.label }, tab: { id: tab?.tab_id, label: tab?.label }, paneId: p?.pane_id } };
	})] });
	await w.expose!.head.ensure();
	const a = openAsk(w.slot, Date.now(), { workspace: "wA", label: "Alpha", first: "first" }), b = openAsk(w.slot, Date.now(), { workspace: "wA", label: "Alpha", first: "second" });
	const head = "sb-head";
	for (const q of [a, b]) towerClient().incoming({ id: head, name: "head tower" } as never, { id: `m-${q.id}`, content: { text: stamp({ from: { id: head, name: "head tower", role: "tower", head: true }, kind: "tower_send", scope: "tower", to: [{ id: "sb-tower-wa", name: "Alpha", role: "tower" }], reply: true, ask: q.id }, q.first) } } as never);
	const run = await claimed(s, 1);
	const [first, second] = run.events;
	assert.ok(first && second, JSON.stringify(run.events));
	const answer = await run.tool("tower_send", { head: true, inReplyTo: a.id, message: "the answer to the first only" }, second.id);
	assert.equal(answer.ok, true, JSON.stringify(answer));
	assert.deepEqual(readRun(r.world.slot, "wA", run.id)!.acted, [first.id]);
	assert.equal((await ask(s, { cmd: "run-release", token: run.token, reason: "new" })).ok, true);
	await until(() => readRun(r.world.slot, "wA", run.id)?.outcome, "the run to end");
	assert.deepEqual(queued().map((e) => [e.id, e.flag]), [[second.id, "returned"]], "B goes back for the next run");
});

test("F001 (I5): a message handed over at forward is not in the brief of the next run's claim after its sender fell to reply", async () => {
	const s = await started();
	r.world.runTimers = { wake: 1000 };
	r.world.ally.level.set(DEV, "forward");
	r.world.ally.add("x1", DEV, "PRIVATE-FIXTURE-123", { awaitsReply: "a".repeat(32), replyExpected: true });
	r.world.expose?.allyWaiting("sb-tower-wa");
	const first = await claimed(s, 1);
	assert.deepEqual(first.events.map((e) => e.id), ["x1"]);
	assert.equal((await ask(s, { cmd: "run-release", token: first.token, reason: "new" })).ok, true);
	r.world.expose?.allyWaiting("sb-tower-wa");
	await until(() => r.runIds().length >= 2, "the device's next run to begin");
	r.world.ally.level.set(DEV, "reply");
	const id = r.runIds()[1]!, pi = r.world.pis.get(id)!;
	await until(() => readRun(r.world.slot, "wA", id)?.pid, "the run's pid to be recorded");
	let got: Record<string, unknown> & { ok: boolean } = { ok: false };
	await until(async () => ((got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })), got.ok && !got.wait), "the claim");
	assert.doesNotMatch(String(got.brief), /PRIVATE-FIXTURE-123/);
	assert.deepEqual(await driven(s, id, got).take(), []);
	await until(() => r.world.ally.takenIds.includes("x1"), "the message dropped");
});

test("MIDRUN5-F001 (I5): a sender who falls to reply while the claim's brief waits on Herdr is held to it: the claim's answer carries neither the message nor its thread row", async () => {
	const s = await started();
	r.world.runTimers = { wake: 1000 };
	r.world.ally.level.set(DEV, "forward");
	r.world.ally.add("x1", DEV, "PRIVATE-FIXTURE-123", { awaitsReply: "a".repeat(32), replyExpected: true });
	r.world.ally.threads.set(DEV, [{ dir: "in", at: Date.now(), id: "x1", kind: "tower", text: "PRIVATE-THREAD-456" }]);
	r.world.expose?.allyWaiting("sb-tower-wa");
	const first = await claimed(s, 1);
	assert.deepEqual(first.events.map((e) => e.id), ["x1"]);
	assert.equal((await ask(s, { cmd: "run-release", token: first.token, reason: "new" })).ok, true);
	r.world.expose?.allyWaiting("sb-tower-wa");
	await until(() => r.runIds().length >= 2, "the device's next run to begin");
	const id = r.runIds()[1]!, pi = r.world.pis.get(id)!;
	await until(() => readRun(r.world.slot, "wA", id)?.pid, "the run's pid to be recorded");
	// The claim gathers its brief at forward, and its sender falls to reply while the brief waits for Herdr's pane list.
	const gate = Promise.withResolvers<void>(), entered = r.world.herdr.gated;
	r.world.herdr.paneListGate = gate.promise;
	try {
		const pending = ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` });
		await until(() => r.world.herdr.gated > entered, "the claim's brief to wait on Herdr");
		r.world.ally.level.set(DEV, "reply");
		r.world.herdr.paneListGate = undefined;
		gate.resolve();
		const got = await pending;
		assert.equal(got.ok, true, JSON.stringify(got));
		assert.doesNotMatch(String(got.brief), /PRIVATE-FIXTURE-123/, "the message");
		assert.doesNotMatch(String(got.brief), /PRIVATE-THREAD-456/, "its thread row");
		assert.deepEqual(await driven(s, id, got).take(), []);
	} finally {
		r.world.herdr.paneListGate = undefined;
		gate.resolve();
	}
	await until(() => r.world.ally.takenIds.includes("x1"), "the message dropped");
});

/** The device's second ally run, claimed: x1 came back to it from a first run that took it at forward and ended without settling it. `lower` runs before the claim. */
const secondAllyRun = async (s: Running, lower?: () => void) => {
	r.world.runTimers = { wake: 1000 };
	r.world.ally.level.set(DEV, "forward");
	r.world.ally.add("x1", DEV, "PRIVATE-FIXTURE-123", { awaitsReply: "a".repeat(32), replyExpected: true });
	r.world.expose?.allyWaiting("sb-tower-wa");
	const first = await claimed(s, 1);
	assert.deepEqual(first.events.map((e) => e.id), ["x1"]);
	assert.equal((await ask(s, { cmd: "run-release", token: first.token, reason: "new" })).ok, true);
	r.world.expose?.allyWaiting("sb-tower-wa");
	await until(() => r.runIds().length >= 2, "the device's next run to begin");
	const id = r.runIds()[1]!, pi = r.world.pis.get(id)!;
	await until(() => readRun(r.world.slot, "wA", id)?.pid, "the run's pid to be recorded");
	lower?.();
	let got: Record<string, unknown> & { ok: boolean } = { ok: false };
	await until(async () => ((got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })), got.ok && !got.wait), "the claim");
	return { id, got, run: driven(s, id, got) };
};

test("MIDRUN4-F001 (I5): the thread in the next run's brief shows no message its sender fell below the level of; the thread read goes through the gate", async () => {
	const s = await started();
	r.world.ally.threads.set(DEV, [{ dir: "in", at: Date.now(), id: "x1", kind: "tower", text: "PRIVATE-FIXTURE-123" }, { dir: "out", at: Date.now(), id: "o1", kind: "tower-reply", text: "OUR-OWN-ANSWER" }]);
	const { got } = await secondAllyRun(s, () => r.world.ally.level.set(DEV, "reply"));
	assert.doesNotMatch(String(got.brief), /PRIVATE-FIXTURE-123/, "the thread row of the dropped message");
	assert.match(String(got.brief), /OUR-OWN-ANSWER/, "what this computer sent stays");
	await until(() => r.world.ally.takenIds.includes("x1"), "the message dropped");
});

test("MIDRUN4-F001 (I5): a message the run's poll offered and the run did not confirm is not offered again once its sender fell below the level it came back under", async () => {
	const s = await started();
	const { run } = await secondAllyRun(s);
	const offered = (await run.poll()).event as Event | undefined;
	assert.equal(offered?.id, "x1");
	r.world.ally.level.set(DEV, "reply");
	const again = await run.poll();
	assert.equal(again.event, undefined, JSON.stringify(again));
	await until(() => r.world.ally.takenIds.includes("x1"), "the message dropped");
});

test("MIDRUN4-F003 (I6): a tower_send that names both a device and a forward is refused before anything is sent, and settles neither the slip nor its turn's event", async () => {
	const s = await started();
	r.world.linkAnswers.set("send", () => ({ ok: true, text: "sent over Straw Link", details: {} }));
	towerClient().incoming(COORD, { id: "m1", content: { text: SLIP } } as never);
	towerClient().incoming(COORD, { id: "m2", content: { text: `${COORD.name} news: FE2 is cut` } } as never);
	const run = await claimed(s, 1), [slip, news] = run.events;
	assert.ok(slip && news, JSON.stringify(run.events));
	for (const args of [{ device: "abcdef", forward: slip.id, message: "plain text" }, { head: true, inReplyTo: "H1", forward: slip.id, message: "x" }, { waitsOn: { event: news.id }, forward: slip.id, message: "x" }, { standing: "notice", device: "abcdef", forward: slip.id, message: "x" }]) {
		const got = await run.tool("tower_send", args, news.id);
		assert.equal(got.ok, false, JSON.stringify(args));
		assert.match(String(got.error), /forward/, JSON.stringify(got));
	}
	assert.deepEqual(r.world.linkCalls.filter((c) => c.body.op === "send"), [], "nothing went over the link");
	assert.deepEqual(readRun(r.world.slot, "wA", run.id)!.acted, [], "no event settled, the turn's least of all");
});

test("MIDRUN4-F010 (I4): two sends of one turn with different text to the same tower each get a delivery id of their own, and Beta's tower queues both; the same send again keeps its id", async () => {
	const s = await started();
	assert.equal((await ask(s, { cmd: "ensure-tower", workspace: "wB" })).ok, true);
	r.world.sessions.push({ id: "sb-tower-wb", name: "tower · Beta" } as never);
	towerClient().incoming(COORD, { id: "m1", content: { text: `${COORD.name}: is the FE2 cut done?` } } as never);
	const run = await claimed(s, 1), turn = run.events[0]!.id;
	// The two sends are under way together: each is held until the other has begun, as two calls of one turn that the model made at once.
	const client = pipeToBeta(), send = client.send.bind(client);
	let entered = 0, open!: () => void;
	const both = new Promise<void>((resolve) => (open = resolve));
	client.send = async (to, options) => {
		if (to === "sb-tower-wb" && ++entered === 2) open();
		if (to === "sb-tower-wb" && entered <= 2) await both;
		return send(to, options);
	};
	const sent = await Promise.all(["FE2 is cut", "and v8.19.0 is tagged"].map((message) => run.tool("tower_send", { workspace: "wB", message }, turn)));
	assert.deepEqual(sent.map((x) => x.ok), [true, true], JSON.stringify(sent));
	const beta = () => [...readQueue(r.world.slot, "wB")].map((e) => e.text.slice(e.text.indexOf("] ") + 2)).sort();
	assert.deepEqual(beta(), ["FE2 is cut", "and v8.19.0 is tagged"], "both reached Beta's queue");
	const ids = towerClient().sent.filter((m) => m.to === "sb-tower-wb").map((m) => fieldsOf(m.text)?.dlv);
	assert.equal(new Set(ids).size, 2, `two delivery ids: ${ids.join(", ")}`);
	assert.equal((await run.tool("tower_send", { workspace: "wB", message: "FE2 is cut" }, turn)).ok, true);
	assert.equal(fieldsOf(towerClient().sent.filter((m) => m.to === "sb-tower-wb").at(-1)!.text)?.dlv, ids[0], "the same send again: the same delivery id");
	assert.deepEqual(beta(), ["FE2 is cut", "and v8.19.0 is tagged"], "and Beta's tower keeps one copy of it");
});

test("MIDRUN5-F010 (I4): two sends of one turn with the same text to the same tower, one that expects a reply and one that does not, get delivery ids of their own, and Beta's tower queues both", async () => {
	const s = await started();
	assert.equal((await ask(s, { cmd: "ensure-tower", workspace: "wB" })).ok, true);
	r.world.sessions.push({ id: "sb-tower-wb", name: "tower · Beta" } as never);
	towerClient().incoming(COORD, { id: "m1", content: { text: `${COORD.name}: is the FE2 cut done?` } } as never);
	const run = await claimed(s, 1), turn = run.events[0]!.id;
	const client = pipeToBeta(), send = client.send.bind(client);
	let entered = 0, open!: () => void;
	const both = new Promise<void>((resolve) => (open = resolve));
	client.send = async (to, options) => {
		if (to === "sb-tower-wb" && ++entered === 2) open();
		if (to === "sb-tower-wb" && entered <= 2) await both;
		return send(to, options);
	};
	const sent = await Promise.all([false, true].map((reply) => run.tool("tower_send", { workspace: "wB", message: "FE2 is cut", reply }, turn)));
	assert.deepEqual(sent.map((x) => x.ok), [true, true], JSON.stringify(sent));
	const ids = towerClient().sent.filter((m) => m.to === "sb-tower-wb").map((m) => fieldsOf(m.text)?.dlv);
	assert.equal(new Set(ids).size, 2, `two delivery ids: ${ids.join(", ")}`);
	await until(() => readQueue(r.world.slot, "wB").length >= 2, "both to reach Beta's queue");
	assert.deepEqual(readQueue(r.world.slot, "wB").map((e) => fieldsOf(e.text)?.reply).sort(), ["expected", "none"], "the one that expects a reply among them");
});

test("MIDRUN4-F010: a tower that gets the same delivery id from one sender with other text queues it as new, and drops the same text again", async () => {
	const s = await started();
	assert.equal((await ask(s, { cmd: "ensure-tower", workspace: "wB" })).ok, true);
	await until(() => r.world.client("sb-tower-wb"), "Beta's tower to register");
	const old = { id: "sb-tower-wx", name: "tower · an older build" }, dlv = "0123456789abcdef";
	const line = (text: string) => stamp({ from: { id: old.id, name: old.name, role: "tower" }, kind: "tower_send", scope: "tower", to: [{ id: "sb-tower-wb", name: "Beta", role: "tower" }], reply: false, dlv }, text);
	for (const [id, text] of [["o1", "FE2 is cut"], ["o2", "and v8.19.0 is tagged"], ["o3", "and v8.19.0 is tagged"]] as const) r.world.client("sb-tower-wb")!.incoming(old as never, { id, content: { text: line(text) } } as never);
	await until(() => readQueue(r.world.slot, "wB").length >= 2, "both texts queued");
	assert.deepEqual(readQueue(r.world.slot, "wB").map((e) => e.messageId), ["o1", "o2"]);
});
