import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { run } from "../src/server/cli.ts";
import { sweepTrainboards } from "../src/server/trainsweep.ts";
import { departedIntegration, departureFile, writeDeparture } from "../src/train/departure.ts";
import { landedWord } from "../src/train/cars.ts";
import { type CarCtx, type CarToolDeps, trainCar } from "../src/traincar.ts";
import { World } from "./fakes.ts";
import { ServerWorld } from "./server-world.ts";
import { appBase, carWorld, type CarWorld, COORD, repo } from "./train-car-rig.ts";
import { cleanup, forwardEntry, MANIFEST_HEADER, rig, type Rig, slipBlock } from "./train-guard-rig.ts";
import { CODE, SHA_A, SHA_B, sb } from "./train-fixtures.ts";

// docs/specs/2026-12-06-integration-advisor.md B.1 and B.5, Rollout slice 2: a change of the main checkout's apps.json takes effect without a reload. A live session reads it at its next run's start and registers `train_car`
// when an app's integration turned on; `train check` reads it at once; a train that departed keeps the settings it departed with (its snapshot, written at the open), while a train opened after the change reads the new ones.

let world: World | undefined, sw: ServerWorld | undefined;
const dirs: string[] = [], worlds: CarWorld[] = [];
afterEach(async () => {
	await world?.stopAll();
	await sw?.close();
	[world, sw] = [undefined, undefined];
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	worlds.splice(0).forEach((w) => w.done());
	cleanup();
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const writeApps = (dir: string, config: unknown) => { mkdirSync(join(dir, ".straw-boss"), { recursive: true }); writeFileSync(join(dir, ".straw-boss", "apps.json"), typeof config === "string" ? config : JSON.stringify(config)); };
const web = (integration?: Record<string, unknown>, top: Record<string, unknown> = {}) => ({ ...(Object.keys(top).length ? { integration: top } : {}), apps: [{ name: "web", dir: ".", match: ["web"], ...(integration ? { integration } : {}) }] });

/** A repository whose main checkout has the apps.json `config`, and a linked worktree of it where a session or a check runs. */
function repoWith(config: unknown) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "psb-live-")));
	dirs.push(root);
	const main = join(root, "shop"), wt = join(root, "wt", "feat");
	mkdirSync(main);
	git(main, "init", "-q");
	writeApps(main, config);
	git(main, "add", ".");
	git(main, "commit", "-qm", "apps");
	git(main, "worktree", "add", "-q", wt, "-b", "feat");
	return { root, main, wt };
}

test("train_car registers on a live session in another worktree, with no session_start, once the main checkout turns an app's integration on; turning it off keeps the tool", async () => {
	const { main, wt } = repoWith(web());
	world = new World();
	sw = new ServerWorld();
	const { slot: _slot, version: _version, by: _by, env: _env, cli: _cli, now: _now, log: _log, ...reach } = sw.ctx({ version: "0.44.0" });
	const a = world.agent({ id: "m", name: "Docs", pane: "wA:p1", tab: "wA:t1", ui: true, env: { HOME: sw.env.HOME! }, deps: { stateDir: world.stateDir, version: "0.44.0", adoptMs: 30, cwd: () => wt, server: sw.server(reach) } });
	await a.start();
	await a.promote();
	await a.run();
	const has = () => a.tools.has("train_car");
	assert.equal(has(), false, "no app has an integration");
	writeApps(main, web({ base: "develop" }));
	assert.equal(has(), false, "nothing changes between runs");
	await a.run();
	assert.equal(has(), true, "the next run's start read the main checkout's file and registered the tool");
	writeApps(main, web());
	await a.run();
	assert.equal(has(), true, "turning off keeps the tool; its calls are refused");
});

test("train_car registers live in a submodule's sessions, in its folder inside the project and in its own worktree outside it, once the project's main checkout turns an app's integration on", async () => {
	const { root, main } = repoWith(web());
	const origin = join(root, "api-origin");
	mkdirSync(origin);
	git(origin, "init", "-q");
	writeFileSync(join(origin, "README"), "api");
	git(origin, "add", ".");
	git(origin, "commit", "-qm", "api");
	git(main, "submodule", "add", "-q", origin, "apps/api");
	git(main, "commit", "-qm", "api");
	const inTree = join(main, "apps", "api"), outside = join(root, "worktrees", "api", "agent-1");
	git(inTree, "worktree", "add", "-q", outside, "-b", "agent-1");
	world = new World();
	sw = new ServerWorld();
	const { slot: _slot, version: _version, by: _by, env: _env, cli: _cli, now: _now, log: _log, ...reach } = sw.ctx({ version: "0.44.0" });
	const session = (id: string, n: number, cwd: string) => world!.agent({ id, name: id, pane: `wA:p${n}`, tab: `wA:t${n}`, ui: true, env: { HOME: sw!.env.HOME! }, deps: { stateDir: world!.stateDir, version: "0.44.0", adoptMs: 30, cwd: () => cwd, server: sw!.server(reach) } });
	const sessions = [session("in-tree", 1, inTree), session("outside", 2, outside)];
	for (const a of sessions) await a.start(), await a.promote(), await a.run();
	assert.deepEqual(sessions.map((a) => a.tools.has("train_car")), [false, false], "no app has an integration");
	writeApps(main, web({ base: "develop" }));
	for (const a of sessions) await a.run();
	assert.deepEqual(sessions.map((a) => a.tools.has("train_car")), [true, true], "each read the project's file at its next run's start");
});

test("train check reads the main checkout's new accept at once, from a worktree", async () => {
	const { main, wt } = repoWith(web({ base: "develop", stages: ["merge"], accept: ["e2e"] }));
	const check = async () => {
		const out: string[] = [];
		const code = await run(["train", "check", "--accept", "none", "--app", "web"], { out: (t) => out.push(t), err: () => {}, stateDir: join(main, ".git", "sb-state"), train: { cwd: wt } });
		return { code, ...(JSON.parse(out.join("")) as { ok: boolean; refusals: string[] }) };
	};
	const before = await check();
	assert.equal(before.code, 2);
	assert.match(before.refusals.join(" "), /accept: none is allowed only for an app whose integration\.accept is empty \(this app requires e2e\)/);
	writeApps(main, web({ base: "develop", stages: ["merge"], accept: [] }));
	assert.deepEqual(await check(), { code: 0, ok: true, refusals: [] });
});

/** A tower that opens trains in a workspace whose checkout is `dir`. */
async function tower(dir: string) {
	world = new World();
	world.autoMains();
	world.herdr.workspace("wA").worktree = { checkout_path: dir };
	const t = world.tower("tower-wA", "wA:t7", "wA:p7");
	await t.start();
	const sender = world.agent({ id: "sender-1", name: "integ-acme", pane: "wA:p1", tab: "wA:t1" });
	await sender.start();
	await sender.promote();
	return t;
}
const manifest = (code: string) => ["train:", "  project: acme", "  app: web", `  code: ${code}`, "  base: develop", "  stages: [merge]"].join("\n");
const M = "2026-11-06-m", N = "2026-11-06-n";

test("the train open keeps the settings the train departs with; an open that fails keeps none and leaves the code free", async () => {
	const { main } = repoWith(web({ base: "develop", stages: ["merge"], accept: ["e2e"], maxCars: 3 }, { maxWaitMin: 20 }));
	const t = await tower(main);
	await t.tool("boss_open_main", { role: "train", request: manifest(M), sender: "sender-1" });
	const file = departureFile(world!.stateDir, "acme", M);
	const kept = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	assert.deepEqual({ ...kept, revision: typeof kept.revision }, { v: 1, project: "acme", code: M, app: "web", file: join(main, ".straw-boss", "apps.json"), revision: "number", defaults: { maxWaitMin: 20 }, apps: { web: { base: "develop", stages: ["merge"], accept: ["e2e"], maxCars: 3 } } });
	assert.equal(existsSync(join(world!.stateDir, "trainboard", "acme", M)), false, "the train's own folder is the train's: no unreadable board holds the project before it writes one");
	world!.herdr.onAgentStart = (pane) => void world!.agent({ id: `plain-${pane.pane_id}`, pane: pane.pane_id }).start(); // joins as a member: the open fails
	await assert.rejects(t.tool("boss_open_main", { role: "train", request: manifest(N), sender: "sender-1" }), /did not become the train of its tab/);
	assert.equal(existsSync(departureFile(world!.stateDir, "acme", N)), false, "a failed open keeps no settings");
});

const trainTodo = (code: string) => ({ v: 1, project: "acme", app: "web", train: code, kind: "train", spec: { cars: [{ tickets: ["T-15"], branch: "fix/t-15", head: SHA_A, coordinator: COORD, departs: "next", accept: "none" }] } });
const asRefusal = (reply: { ok: boolean; reason?: string }) => (assert.equal(reply.ok, false, "refused"), reply.reason!);
const accepting = (accept: string[]) => JSON.stringify(web({ base: "develop", stages: ["merge"], accept }));

test("a departed train's guard reads the settings it departed with, and a train with no snapshot reads the file as it is now", async () => {
	// The train's manifest check: the car takes accept: none, which its app allowed when it departed.
	const manifest = [MANIFEST_HEADER, slipBlock({ accept: "none" }), ""].join("\n");
	const assemble = (r: Rig) => sb({ kind: "assemble", name: "round 1" }, { check: { type: "git", cwd: r.cwd, contains: [SHA_B] }, on: { head: SHA_A }, cars: ["T-15"] });
	const departed = rig({ manifest, apps: accepting([]) });
	writeDeparture(departed.stateDir, { project: "acme", code: CODE }, departed.cwd, "web");
	writeApps(departed.cwd, accepting(["uat"]));
	assert.equal((await departed.create(assemble(departed))).ok, true, "the snapshot's accept, not the file's");
	const fresh = rig({ manifest, apps: accepting(["uat"]) });
	assert.match(asRefusal(await fresh.create(assemble(fresh))), /car T-15: accept: none is allowed only for an app whose integration\.accept is empty/, "no snapshot: the file now");
	// The integrator's `train` todo of a departed train, and of the next one.
	const integ = rig({ main: true, train: false, apps: accepting([]) });
	writeDeparture(integ.stateDir, { project: "acme", code: CODE }, integ.cwd, "web");
	writeApps(integ.cwd, accepting(["uat"]));
	assert.equal((await integ.create(trainTodo(CODE))).ok, true);
	assert.match(asRefusal(await integ.create(trainTodo("2026-11-06-n"))), /accept: none is allowed only for an app whose integration\.accept is empty \(this app requires uat\)/);
	// A snapshot that cannot be read is no settings at all: the train's todo is refused, never read from the file instead.
	writeFileSync(departureFile(integ.stateDir, "acme", CODE), "{");
	assert.match(asRefusal(await integ.update(1, "in_progress")), /departed with are unknown/);
	assert.equal(departedIntegration(integ.stateDir, "acme", "2026-11-06-o", "web"), undefined, "no snapshot");
});

test("a car received for a departed train is checked against the base the train departed with; one for the next train against the file now", async () => {
	const w = carWorld();
	worlds.push(w);
	const { pushed } = repo(w);
	writeDeparture(w.stateDir, { project: "acme", code: CODE }, w.checkout, "web");
	appBase(w, "x..y"); // the file now names no usable base
	const deps: CarToolDeps = { role: () => "main", train: () => undefined, manifest: () => undefined, client: w.integ, home: w.root };
	const forward = (ticket: string) => { const text = slipBlock({ tickets: ticket, head: pushed }); w.book.noteForward({ fwd: "e".repeat(16), from: COORD, to: ["sess-integ-1"], text }); return { cwd: "/", sessionManager: { getBranch: () => [forwardEntry(COORD, text)] } } as CarCtx; };
	await assert.rejects(trainCar(deps, { car: "T-21", state: "received", train: CODE, departs: "next train", project: "acme" }, forward("T-21")), (e: Error) => e.message === landedWord("T-21", pushed, "is on develop of the project's remote already"));
	await assert.rejects(trainCar(deps, { car: "T-22", state: "received", train: "2026-11-06-n", departs: "next train", project: "acme" }, forward("T-22")), /names no usable integration\.base in the apps\.json of the integrator's workspace checkout/);
});

test("the sweep removes a departed train's settings with its folder, and settings with no train folder after the keep time", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "psb-live-sweep-")));
	dirs.push(root);
	const stateDir = join(root, "state"), checkout = join(root, "c");
	writeApps(checkout, web({ base: "develop" }));
	const orphan = writeDeparture(stateDir, { project: "acme", code: "2026-10-01-a" }, checkout, "web")!;
	const now = Date.now();
	assert.equal(sweepTrainboards({ stateDir, now: () => now }).removed.length, 0);
	assert.equal(existsSync(orphan), true, "young: a train may not have written its board yet");
	assert.equal(existsSync(departureFile(stateDir, "acme", "2026-10-01-a")), true);
	sweepTrainboards({ stateDir, now: () => now + 31 * 24 * 3_600_000 });
	assert.equal(existsSync(orphan), false, "older than the keep time, with no train folder");
});
