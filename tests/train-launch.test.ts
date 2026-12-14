import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { trainProjectDir } from "../src/train/appsconfig.ts";
import { departureFile, writeDeparture } from "../src/train/departure.ts";
import { trainFolder } from "../src/train/launch.ts";
import { World } from "./fakes.ts";
import { CODE, evidence, slip } from "./train-fixtures.ts";
import { cleanup, MANIFEST_HEADER, rig } from "./train-guard-rig.ts";

let world: World;
afterEach(async () => { await world?.stopAll(); cleanup(); });
const entry = { name: "web", dir: "apps/client", integration: { base: "develop", stages: ["merge"] } };
async function fixture() {
	world = new World();
	const root = join(realpathSync(world.stateDir), "checkout"), app = join(root, entry.dir);
	mkdirSync(join(root, ".straw-boss"), { recursive: true });
	mkdirSync(join(root, ".git"));
	mkdirSync(join(app, ".git"), { recursive: true });
	const file = join(root, ".straw-boss", "apps.json"), config = (...apps: unknown[]) => writeFileSync(file, JSON.stringify({ integration: { project: "acme", maxTrains: 1 }, apps }));
	config(entry);
	world.herdr.workspace("wA").worktree = { checkout_path: root };
	const tower = world.tower("tower-1", "wA:t7", "wA:p7");
	await tower.start();
	await world.agent({ id: "integ", pane: "wA:p1", tab: "wA:t1" }).start();
	world.autoMains();
	const open = (request = MANIFEST_HEADER) => tower.tool("boss_open_main", { role: "train", sender: "integ", request });
	return { root, app, file, config, open, tower, created: () => world.herdr.commands("tab", "create") };
}

test("the new pi sees the app layer, but project settings, quota, departures and non-trains use the checkout", async () => {
	const { root, app, file, open, tower, created } = await fixture();
	writeFileSync(join(app, "AGENTS.md"), "app layer sentinel");
	await open(`${MANIFEST_HEADER}  cwd: /ignored\n  dir: ../ignored`);
	const cwd = created()[0]![created()[0]!.indexOf("--cwd") + 1]!;
	assert.equal(cwd, app);
	assert.equal(readFileSync(join(cwd, "AGENTS.md"), "utf8"), "app layer sentinel");
	assert.equal(JSON.parse(readFileSync(departureFile(world.stateDir, "acme", CODE), "utf8")).file, file);
	await assert.rejects(open(MANIFEST_HEADER.replace(CODE, "2026-11-06-b")), /maxTrains is 1/);
	await tower.tool("boss_open_main", { sender: "integ", request: "normal" });
	assert.ok(created()[1]!.includes(root));
});

test("a single slip app selects the configured folder even without a header app", async () => {
	const { app, open, created } = await fixture();
	await open(`${MANIFEST_HEADER.replace("  app: web\n", "")}\n${slip()}`);
	assert.ok(created()[0]!.includes(app));
});

test("unspecified app dir retains the original cwd", async () => {
	const { config, root, open, created } = await fixture();
	config({ ...entry, dir: undefined });
	await open();
	assert.ok(created()[0]!.includes(root));
});

test("no tab or snapshot for unsafe, missing, ambiguous or conflicting app destinations", async () => {
	const { config, root, app, open, created } = await fixture();
	symlinkSync(world.stateDir, join(root, "elsewhere"), "dir");
	writeFileSync(join(root, "file"), "plain file");
	for (const dir of [null, 12, "", " ", "../checkout", "apps/../apps/client", app, "C:\\app", "elsewhere", "missing", "file", "apps\0client"]) {
		config({ ...entry, dir });
		await assert.rejects(open(), /app.*dir/i, JSON.stringify(dir));
	}
	config(entry, { ...entry, dir: "." });
	await assert.rejects(open(), /app.*web/i);
	config(entry, { ...entry, name: "api", dir: "." });
	for (const text of [MANIFEST_HEADER + "app: api", MANIFEST_HEADER.replace("app: web", "app: unknown"), MANIFEST_HEADER.replace("app: web", "app: ../web"), `${MANIFEST_HEADER}\ncar: api`, MANIFEST_HEADER.replace("  app: web\n", "")]) await assert.rejects(open(text), /app/i);
	assert.deepEqual(created(), []);
	assert.throws(() => readFileSync(departureFile(world.stateDir, "acme", CODE)), /ENOENT/);
});

test("the app's settings get the same pre-tab check as the project's", async () => {
	const { app, open, created } = await fixture();
	mkdirSync(join(app, ".pi"));
	writeFileSync(join(app, ".pi", "settings.json"), "x".repeat(2 * 1024 * 1024));
	await assert.rejects(open(), /settings\.json/);
	assert.deepEqual(created(), []);
});

test("a symlinked project opens its real app but resolves relative evidence from the project snapshot", () => {
	const r = rig({ apps: JSON.stringify({ apps: [{ ...entry, integration: { ...entry.integration, accept: ["e2e"] } }] }), manifest: `${MANIFEST_HEADER}\n${slip({ accept: "accept.json" })}` });
	mkdirSync(join(r.cwd, ".git"));
	mkdirSync(join(r.cwd, entry.dir, ".git"), { recursive: true });
	const alias = join(r.root, "alias");
	symlinkSync(r.cwd, alias, "dir");
	const app = trainFolder(alias, "acme", "web");
	assert.equal(app, join(r.cwd, entry.dir));
	const snapshot = writeDeparture(r.stateDir, { project: "acme", code: CODE }, alias, "web");
	assert.ok(snapshot);
	assert.equal(JSON.parse(readFileSync(snapshot, "utf8")).file, join(alias, ".straw-boss", "apps.json"));
	writeFileSync(join(r.cwd, "accept.json"), JSON.stringify(evidence({}, { evidence: "report.log" })));
	writeFileSync(join(r.cwd, "report.log"), "passed");
	const parsed = r.guard.manifestOf({ ...r.ctx, cwd: app });
	assert.deepEqual(parsed?.leftOut, []);
	assert.ok(parsed?.cars[0]?.evidence?.includes("report.log"));
});

test("a linked checkout keeps its own evidence root even when the main config is reached through an alias", () => {
	const r = rig({ apps: JSON.stringify({ apps: [entry] }) });
	const linked = join(r.root, "linked"), gitdir = join(r.cwd, ".git", "worktrees", "linked"), alias = join(r.root, "alias");
	mkdirSync(gitdir, { recursive: true });
	writeFileSync(join(gitdir, "commondir"), "../..\n");
	mkdirSync(join(linked, entry.dir, ".git"), { recursive: true });
	writeFileSync(join(linked, ".git"), `gitdir: ${gitdir}\n`);
	symlinkSync(r.cwd, alias, "dir");
	const app = trainFolder(linked, "acme", "web");
	assert.equal(app, join(linked, entry.dir));
	const snapshot = join(alias, ".straw-boss", "apps.json");
	assert.equal(trainProjectDir(app, snapshot), linked);
	symlinkSync(join(r.cwd, ".straw-boss"), join(app, ".straw-boss"), "dir");
	assert.equal(trainProjectDir(app, snapshot), linked, "the app linking the project config does not own the evidence");
	assert.equal(trainProjectDir(app, join(r.root, "unrelated", "apps.json")), app);
});

test("the guard resolves project acceptance and relative evidence above an app with its own repository", () => {
	const r = rig({ apps: JSON.stringify({ apps: [{ ...entry, integration: { ...entry.integration, accept: ["e2e"] } }] }), manifest: `${MANIFEST_HEADER}\n${slip({ accept: "accept.json" })}` });
	writeFileSync(join(r.cwd, "accept.json"), JSON.stringify(evidence({}, { evidence: "report.log" })));
	writeFileSync(join(r.cwd, "report.log"), "passed");
	mkdirSync(join(r.cwd, ".git"));
	const app = join(r.cwd, entry.dir);
	mkdirSync(join(app, ".git"), { recursive: true });
	const parsed = r.guard.manifestOf({ ...r.ctx, cwd: app });
	assert.deepEqual(parsed?.leftOut, []);
	assert.ok(parsed?.cars[0]?.evidence?.includes("report.log"));
});
