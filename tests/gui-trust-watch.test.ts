import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { get } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startGui, type Gui } from "../src/gui.ts";
import type { Net } from "../src/net.ts";
import { createTrustServe } from "../src/trust/serve.ts";
import { bundle } from "./gui-fakes.ts";
import { until } from "./server-world.ts";

const scope = { box: false, has: () => false };
const question: Net = { bases: [], trust: [{ id: "00000000-0000-4000-8000-000000000001", digest: "a".repeat(64), folder: "/work/demo", agents: [], found: [] }] };

test("an idle GUI has no trust directory watch to close synchronously, even when an operate session polls", async () => {
	const dir = join(homedir(), "idle-trust"), trust = createTrustServe({ dir, herdr: "test", world: async () => ({ panes: [], workspaces: [] }) });
	// Only the real watch would create its directory here: the test's net reading does not list requests.
	const gui = await startGui({ dir: bundle, trust, read: async () => ({ bases: [] }) });
	try {
		gui.operate.open(() => {});
		await gui.operate.snapshot(scope, true);
		assert.equal((await fetch(gui.url + "index.html")).status, 200);
		assert.equal((await fetch(`http://127.0.0.1:${gui.port}/wrong/events`)).status, 403);
	} finally { await gui.stop(); }
	assert.equal(existsSync(dir), false, "no page listened, so nothing needed to watch the directory");
});

// Deliver a directory change explicitly, including one queued before close. No poll can supply the missing update.
async function serve(t: TestContext, read: () => Promise<Net>) {
	const pokes: (() => void)[] = [], closed: number[] = [], reads: number[] = [];
	const gui = await startGui({ dir: bundle, pollMs: 60_000, idleMs: 60_000, read: () => (reads.push(pokes.length), read()), trust: {
		answer: async () => assert.fail("no answer expected"),
		watch(poke) { const id = pokes.push(poke); return () => void closed.push(id); },
	} });
	t.after(() => gui.stop());
	return { gui, pokes, closed, reads };
}

function stream(gui: Gui, remote?: Record<string, string>) {
	let wire = "";
	const req = get({ host: "127.0.0.1", port: remote ? gui.remotePort : gui.port, path: `/${gui.token}/events`, headers: remote, agent: false }, res => {
		res.setEncoding("utf8").on("data", chunk => (wire += chunk));
	});
	req.on("error", () => {});
	return { close: () => req.destroy(), saw: (net: Net) => wire.includes(`data: ${JSON.stringify(net)}\n\n`) };
}

test("the first stream watches before reading, the last leaves no watch, and a reconnect takes a fresh one", async t => {
	let net: Net = { bases: [] };
	const { gui, pokes, closed, reads } = await serve(t, async () => net);
	const a = stream(gui), b = stream(gui);
	await until(() => a.saw(net) && b.saw(net), "both snapshots");
	assert.equal(reads[0], 1);
	assert.equal(pokes.length, 1);
	a.close();
	await until(() => gui.pages() === 1, "first disconnect");
	assert.deepEqual(closed, []);
	net = question;
	pokes[0]!();
	await until(() => b.saw(question), "the remaining page to see the question");
	gui.operate.open(() => {});
	b.close();
	await until(() => gui.pages() === 0, "last disconnect");
	assert.deepEqual(closed, [1]);
	net = { bases: [] };
	const c = stream(gui);
	await until(() => c.saw(net), "the question that ended while idle to disappear");
	assert.equal(pokes.length, 2);
	const before = reads.length;
	pokes[0]!();
	assert.equal(reads.length, before, "late event from the previous watch");
	net = { bases: [], trust: [] };
	pokes[1]!();
	await until(() => c.saw(net), "the new watch to refresh");
	assert.equal(reads.length, before + 1);
	c.close();
	await until(() => gui.pages() === 0, "reconnected page to leave");
	assert.deepEqual(closed, [1, 2]);
});

test("a paired page alone gets trust changes; disabling remote releases the watch", async t => {
	let net: Net = { bases: [] };
	const { gui, pokes, closed } = await serve(t, async () => net);
	const host = "box.tail1.ts.net:8443", login = "me@example.com", headers = { host, "tailscale-user-login": login };
	gui.access.enable({ host, login });
	const cookie = await new Promise<string>((resolve, reject) => {
		get({ host: "127.0.0.1", port: gui.remotePort, path: `/${gui.token}/pair/${gui.access.pair()}`, headers, agent: false }, res => {
			res.resume();
			resolve(String(res.headers["set-cookie"]).split(";")[0]!);
		}).on("error", reject);
	});
	assert.equal(pokes.length, 0, "pairing is not listening");
	const paired = stream(gui, { ...headers, cookie });
	await until(() => paired.saw(net), "paired snapshot");
	assert.equal(gui.pages(), 0, "not a local page");
	net = question;
	pokes[0]!();
	await until(() => paired.saw(net), "the phone to see the question");
	gui.access.disable();
	await until(() => closed.length === 1, "remote stream teardown");
});

test("the first stream catches a question that arrived after an in-flight read took its snapshot", async t => {
	const held = Promise.withResolvers<void>();
	let net: Net = { bases: [] };
	const { gui } = await serve(t, async () => { const snapshot = net; await held.promise; return snapshot; });
	const reading = gui.operate.snapshot(scope, true);
	net = question;
	const page = stream(gui);
	await until(() => gui.pages() === 1, "page attached during the read");
	held.resolve();
	await reading;
	await until(() => page.saw(question), "a fresh reading after attachment");
});

test("changes during a read need one more reading, not the next poll", async t => {
	const held = Promise.withResolvers<void>();
	let net: Net = { bases: [] };
	const { gui, pokes, reads } = await serve(t, async () => { const snapshot = net; await held.promise; return snapshot; });
	const page = stream(gui);
	await until(() => reads.length === 1, "first reading started");
	net = question;
	pokes[0]!();
	pokes[0]!();
	held.resolve();
	await until(() => page.saw(question), "the change that raced the initial snapshot");
	assert.equal(reads.length, 2);
});

test("stop closes once, ignoring queued changes and the pulses from closing sessions and streams", async t => {
	const { gui, pokes, closed, reads } = await serve(t, async () => ({ bases: [] }));
	gui.operate.open(() => {});
	const a = stream(gui), b = stream(gui);
	await until(() => a.saw({ bases: [] }) && b.saw({ bases: [] }), "two pages before shutdown");
	const before = reads.length, stopping = gui.stop();
	pokes[0]!();
	await stopping;
	await until(() => gui.pages() === 0, "both requests closed");
	assert.equal(reads.length, before);
	assert.equal(pokes.length, 1);
	assert.deepEqual(closed, [1]);
});
