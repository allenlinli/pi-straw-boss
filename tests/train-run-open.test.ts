import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { callControl } from "../src/server/socket.ts";
import type { Towers } from "../src/server/towers.ts";
import { bundle, noLink, noTailscale } from "./gui-fakes.ts";
import { type Running, until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";
import { SHA_A, SHA_B } from "./train-fixtures.ts";

// boss_open_main with role "train" in a tower run of the sb server (docs/specs/2026-11-07-train-workers.md §3.3, task 3): a local run's role reaches the opener, an ally run opens no train.

let world: TowerWorld;
let towers: Towers | undefined;
beforeEach(() => {
	world = new TowerWorld();
	world.setFlag(true);
	towers = undefined;
});
afterEach(() => world.close());

type Reply = Record<string, unknown> & { ok: boolean; error?: string };
const ask = (r: Running, cmd: Record<string, unknown>) => callControl(r.handle.endpoint, world.record()!.secret, cmd as { cmd: string }).then((x) => x.reply as Reply);
const started = async () => {
	const s = await world.start({
		gui: { bundle, tailscale: noTailscale, link: noLink, bindWaitMs: 200, restart: () => ({ status: 202, body: { restarting: true } }) },
		towers: { ...world.options().options.towers, expose: (t: Towers) => (towers = t) },
	});
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	return s;
};
const localToken = async (s: Running) => {
	world.client("sb-tower-wa")!.incoming({ id: "main-1", name: "docs-main" }, { id: "m0", content: { text: "go" } });
	await until(() => world.pis.size === 1, "the run");
	const [id, pi] = [...world.pis.entries()][0]!;
	let got: Reply | undefined;
	await until(async () => ((got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })), got.ok && !got.wait), "the claim");
	return String(got!.token);
};
const tool = (s: Running, token: unknown, name: string, args: Record<string, unknown> = {}) => ask(s, { cmd: "run-tool", token, tool: name, args });

test("a local run's role reaches the opener: a role other than train is refused by it, a train without a manifest is refused with what is missing", async () => {
	const s = await started();
	const token = await localToken(s);
	world.sessions = [{ id: "main-1", name: "docs-main" }];
	const bad = await tool(s, token, "boss_open_main", { request: "x", sender: "docs-main", role: "main" });
	assert.equal(bad.ok, false);
	assert.match(String(bad.error), /role must be "train"/);
	const none = await tool(s, token, "boss_open_main", { request: "merge the cars", sender: "docs-main", role: "train" });
	assert.equal(none.ok, false);
	assert.match(String(none.error), /missing project and code/);
});

test("an ally run opens no train, before the gate asks the boss anything", async () => {
	const s = await started();
	const token = towers!.runs.mint("wA", { kind: "ally", device: "d1", level: "dispatch", team: "team-1" });
	for (const extra of [{}, { toolCallId: "tc-1" }]) {
		const got = await ask(s, { cmd: "run-tool", token, tool: "boss_open_main", args: { request: "project: a\ncode: 2026-11-06-m", sender: "x", role: "train" }, ...extra });
		assert.equal(got.ok, false);
		assert.match(String(got.error), /An ally run opens no train/);
	}
});

// Live 2026-11-30, train 1130q: the integrator's call_tower carried the manifest with each car's slip (`head: <40 hex>` on a line of its own, appended by sb), and the tower's model restated the cars as
// `1. MP-6031 branch agent/mp-6031 head 34d6f3b1…` in the request it passed. The server read no head from that text, so the train it opened could set none of its four cars' fates. The manifest a train
// opens on is the one the integrator sent, which the server finds among the messages the run took, as the integrator's door finds a slip: the run's words do not decide which cars a train may set.
const INTEG = { id: "integ-1", name: "integ acme" };
const TRAIN_CODE = "2026-11-30-q";
const carSlip = (ticket: string, head: string) => ["car: web", `tickets: ${ticket}`, `branch: fix/${ticket.toLowerCase()}`, `head: ${head}`, `tested-on: ${head}`, "migrations: none", "lane: normal", "deploy: none", "departs: next", "accept: none", `auth: "ship it"`, "coordinator: main-1"].join("\n");
const header = ["train:", "project: acme", `code: ${TRAIN_CODE}`, "app: web", "base: develop", "stages: assemble, review, full-check, merge, land", "integrator: integ-1", "", "Brief:", "- Base origin/develop 368a31e682; the chain merges clean."].join("\n");
const sentManifest = `${header}\n\n${carSlip("T-15", SHA_A)}\n\n${carSlip("T-16", SHA_B)}`;
const restated = `${header.replace(/^train:\n/, "")}\n\ncars (web, all lane normal):\n1. T-15 branch fix/t-15 head ${SHA_A} accept none\n2. T-16 branch fix/t-16 head ${SHA_B} accept none`;
const callTowerText = (text: string) => `[straw net from="${INTEG.name}" id=${INTEG.id} role=main workspace=Alpha kind=call_tower scope=tower to=x reply=expected why=shared] ${text}`;

async function trainServer(noted: { heads: string[]; base?: string; code: string }[]) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "psb-train-run-")));
	mkdirSync(join(dir, ".straw-boss"));
	mkdirSync(join(dir, ".git"));
	writeFileSync(join(dir, ".straw-boss", "apps.json"), JSON.stringify({ integration: { project: "acme" }, apps: [{ name: "web", dir: "apps/web", integration: { base: "develop", stages: ["merge"] } }] }));
	world.herdr.workspace("wA").worktree = { checkout_path: dir };
	const cars = { noteForward() {}, noteTrain: (t: { heads: string[]; base?: string; code: string }) => void noted.push(t), remoteOf: async () => undefined, appRemotesOf: async () => ({}), appNamesOf: async () => [] };
	const s = await world.start({ towers: { ...world.options().options.towers, cars: cars as never } });
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	const orig = world.herdr.onAgentStart!;
	world.herdr.onAgentStart = (p, args) => {
		orig(p, args);
		if (args.includes("--sb-run")) return;
		p.tokens.sb_role = "train";
		world.sessions.push({ id: "train-1", name: args[args.indexOf("--name") + 1]!, herdrLocation: { status: "ok", workspace: { id: "wA", label: "Alpha" }, tab: { id: p.tab_id, label: "train" }, paneId: p.pane_id } as never });
	};
	return { s, dir };
}
/** The first run, claimed, with every event waiting for it taken. */
async function takenRun(s: Running) {
	await until(() => world.pis.size === 1, "the run");
	const [id, pi] = [...world.pis.entries()][0]!;
	let got: Reply | undefined;
	await until(async () => ((got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })), got.ok && !got.wait), "the claim");
	const token = String(got!.token);
	for (;;) {
		const event = (await ask(s, { cmd: "run-poll", token, idle: true })).event as { id: string } | undefined;
		if (!event) break;
		assert.equal((await ask(s, { cmd: "run-taken", token, id: event.id })).ok, true);
	}
	return token;
}

test("1130q: a train opens on the manifest the integrator sent, so the server learns every car's head from its slips, whatever the run restated in its request", async () => {
	const noted: { heads: string[]; base?: string; code: string }[] = [];
	const { s, dir } = await trainServer(noted);
	try {
		world.sessions = [{ ...INTEG, herdrLocation: { status: "ok", workspace: { id: "wA", label: "Alpha" }, tab: { id: "wA:t1", label: "integ" }, paneId: "wA:p1" } as never }];
		world.client("sb-tower-wa")!.incoming(INTEG, { id: "m1", content: { text: callTowerText(sentManifest) } } as never);
		const token = await takenRun(s);
		const opened = await tool(s, token, "boss_open_main", { role: "train", request: restated, sender: INTEG.id, label: "train 1130q" });
		assert.equal(opened.ok, true, JSON.stringify(opened));
		assert.deepEqual(noted.map((n) => [n.code, n.base, n.heads]), [[TRAIN_CODE, "develop", [SHA_A, SHA_B]]], "the server holds both cars of the manifest");
		const handoff = world.client("sb-tower-wa")!.sent.find((m) => m.to === "train-1")?.text ?? "";
		assert.ok(handoff.endsWith(`Request, verbatim:\n${sentManifest}`), `the train gets the manifest as the integrator sent it:\n${handoff.slice(-400)}`);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("1130q: with no manifest of that code from that sender among the run's messages, a request that names no car head opens no train: such a train could set no car's fate", async () => {
	const noted: { heads: string[]; base?: string; code: string }[] = [];
	const { s, dir } = await trainServer(noted);
	try {
		world.sessions = [{ ...INTEG, herdrLocation: { status: "ok", workspace: { id: "wA", label: "Alpha" }, tab: { id: "wA:t1", label: "integ" }, paneId: "wA:p1" } as never }];
		world.client("sb-tower-wa")!.incoming(INTEG, { id: "m1", content: { text: callTowerText(sentManifest.replace(TRAIN_CODE, "2026-11-30-r")) } } as never);
		const token = await takenRun(s);
		const refused = await tool(s, token, "boss_open_main", { role: "train", request: restated, sender: INTEG.id });
		assert.equal(refused.ok, false);
		assert.match(String(refused.error), /names no car's head \(head: <40 hex>\)/);
		assert.deepEqual(noted, []);
		assert.equal(world.herdr.commands("tab", "create").filter((a) => a.includes("STRAW_BOSS_ROLE=train")).length, 0, "nothing opened");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
