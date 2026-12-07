import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../src/server/cli.ts";
import * as funnel from "../src/train/appsconfig.ts";
import { checkoutProject, hasIntegrationApp, noTrainRefusal, openRefusal, readAppIntegration, readApps, readMaxTrains, validateApps } from "../src/train/appsconfig.ts";

// docs/specs/2026-12-06-integration-advisor.md B.1 and B.3, Rollout slice 1: every reader of apps.json reads it through one funnel (train/appsconfig.ts), which resolves the file of the repository's main checkout from any of its
// worktrees by file reads only (the worktree's `.git` file, its git dir's `commondir`, the common dir's folder). A worktree whose branch edited its own copy reads the main checkout's. One `validateApps` gives the refusals
// `train check` and the train open give, so they cannot disagree.

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (dir: string, config: unknown) => { mkdirSync(join(dir, ".straw-boss"), { recursive: true }); writeFileSync(join(dir, ".straw-boss", "apps.json"), JSON.stringify(config)); };
const fileOf = (dir: string) => join(dir, ".straw-boss", "apps.json");
const apps = (base: string, top: Record<string, unknown> = {}) => ({ integration: { maxTrains: 2, project: "shop", ...top }, apps: [{ name: "web", dir: ".", match: ["web"], integration: { base, stages: ["merge"], accept: ["e2e"] } }] });
const baseOf = (dir: string) => { const read = readApps(dir); assert.ok(read.ok, read.ok ? "" : read.refusal); return (read.apps[0]!.integration as { base: string }).base; };
const temp = () => { const root = realpathSync(mkdtempSync(join(tmpdir(), "psb-funnel-"))); dirs.push(root); return root; };

/** A repository whose committed apps.json names base `develop`, and a linked worktree on a branch that edited its copy to base `feature` (another maxTrains and project too). */
function repo() {
	const root = temp(), main = join(root, "shop"), wt = join(root, "wt", "feat");
	mkdirSync(main);
	git(main, "init", "-q");
	write(main, apps("develop"));
	git(main, "add", ".");
	git(main, "commit", "-qm", "apps");
	git(main, "worktree", "add", "-q", wt, "-b", "feat");
	write(wt, apps("feature", { maxTrains: 7, project: "other" }));
	return { root, main, wt };
}

test("a linked worktree whose branch edited apps.json reads the main checkout's file, through every reader", () => {
	const { main, wt } = repo();
	for (const dir of [main, wt]) {
		const read = readApps(dir);
		assert.equal(read.file, fileOf(main), dir);
		assert.equal(baseOf(dir), "develop", dir);
		assert.equal(readMaxTrains(dir), 2, dir);
		assert.deepEqual(((p) => p.ok && [p.project, p.file])(checkoutProject(dir)), ["shop", fileOf(main)], dir);
		assert.equal(readAppIntegration(dir, "web").ok, true, dir);
		assert.equal(noTrainRefusal(dir, ["web"]), undefined, dir);
		assert.equal(hasIntegrationApp(dir), true, dir);
	}
});

test("the common-dir lookup works from a nested folder of a worktree, and the file is read again at every use", () => {
	const { main, wt } = repo(), nested = join(wt, "apps", "web", "src");
	mkdirSync(nested, { recursive: true });
	assert.equal(readApps(nested).file, fileOf(main));
	assert.equal(readMaxTrains(nested), 2);
	write(main, apps("release", { maxTrains: 4 }));
	assert.equal(baseOf(nested), "release", "the lookup is cached, never the file");
	assert.equal(readMaxTrains(wt), 4);
});

test("a worktree reads no copy of its own: with none in the main checkout, the file is missing for it too", () => {
	const { main, wt } = repo();
	rmSync(fileOf(main));
	const read = readApps(wt);
	assert.equal(read.ok, false);
	assert.equal(!read.ok && read.missing, true);
	assert.match(!read.ok ? read.refusal : "", new RegExp(`^${fileOf(main).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} or .* is not there`));
	assert.equal(hasIntegrationApp(wt), false);
	assert.equal(readMaxTrains(wt), 3, "the default, as with no file");
});

test("a worktree of a bare repository has no main checkout and reads its own copy; a submodule reads its own", () => {
	const { root, main } = repo();
	const bare = join(root, "bare.git"), wt = join(root, "bare-wt");
	git(root, "clone", "-q", "--bare", main, bare);
	git(bare, "worktree", "add", "-q", wt, "-b", "side");
	write(wt, apps("own"));
	assert.equal(readApps(wt).file, fileOf(wt));
	assert.equal(baseOf(wt), "own");
	const sub = join(main, "vendor", "lib");
	git(main, "submodule", "add", "-q", main, "vendor/lib");
	write(sub, apps("lib"));
	assert.equal(readApps(sub).file, fileOf(sub), "a submodule is a repository of its own");
});

test("the lookup follows a checkout that appears later: a repository made in a folder read before, and a removed worktree's path cloned again", () => {
	const { root, main, wt } = repo();
	const inner = join(main, "tools", "gen");
	mkdirSync(inner, { recursive: true });
	assert.equal(readApps(inner).file, fileOf(main), "a plain folder of the main checkout");
	git(inner, "init", "-q");
	write(inner, apps("gen"));
	assert.equal(readApps(inner).file, fileOf(inner), "now a repository of its own");
	assert.equal(readApps(wt).file, fileOf(main));
	git(main, "worktree", "remove", "--force", wt);
	git(root, "clone", "-q", main, wt);
	write(wt, apps("clone"));
	assert.equal(readApps(wt).file, fileOf(wt), "the path is a main checkout now");
	assert.equal(baseOf(wt), "clone");
});

test("no module parses apps.json outside the funnel: no source names the file's path, and the funnel keeps its resolver to itself", () => {
	const files: string[] = [];
	const walk = (dir: string) => { for (const e of readdirSync(dir, { withFileTypes: true })) e.isDirectory() ? walk(join(dir, e.name)) : /\.(ts|mts|mjs)$/.test(e.name) && files.push(join(dir, e.name)); };
	walk(SRC);
	// A string that is a path ending in apps.json (`"apps.json"`, `".straw-boss/apps.json"`, `` `${root}/.claude/straw-boss/apps.json` ``) builds the path; prose that names the file does not match.
	const path = /["'`](?:[^"'`\s]*[\\/])?apps\.json["'`]/;
	const naming = files.filter((file) => !file.endsWith(join("train", "appsconfig.ts")) && readFileSync(file, "utf8").split("\n").some((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line) && path.test(line)));
	assert.deepEqual(naming, []);
	assert.ok(readFileSync(join(SRC, "train", "appsconfig.ts"), "utf8").split("\n").some((line) => path.test(line)), "the funnel itself names it (the check can see a path)");
	assert.equal("appsFile" in funnel, false, "the path resolver is not exported: a reader gets the file's content, never its path to read");
});

test("validateApps gathers the refusals of the whole file, and train check and the train open give the same for one bad file", async () => {
	const { main, wt } = repo();
	const file = fileOf(main);
	const bad = { integration: { maxTrains: 0, project: "a b", skill: "two words" }, apps: [
		{ name: "web", dir: ".", integration: { base: "develop", stages: ["merge", "uat"], accept: "e2e", targets: { prod: { mode: "auto", version: { path: "meta.version" } } } } },
		{ name: "api", dir: "api", integration: { base: "main", minCars: 0, budget: 4, skill: "x/y" } },
		{ name: "docs", dir: "docs" },
	] };
	const all = validateApps(bad, file);
	for (const word of [/integration\.maxTrains must be a whole number from 1 to 32, not 0/, /integration\.project must be a path-safe name, not "a b"/, /integration\.skill must be/, /app web: stages lists "uat"/, /app web: integration\.accept must be a list/, /app web: integration\.targets\.prod\.version requires exactly one of url or argv/, /app api: integration\.minCars must be a whole number from 1 to 32/, /app api: integration\.skill must be/]) assert.ok(all.some((r) => word.test(r)), `${word} in ${JSON.stringify(all)}`);
	assert.ok(!validateApps(bad, file, "web").some((r) => /app api/.test(r)), "an app named: the top level and that app only");
	assert.deepEqual(validateApps(apps("develop"), file), [], "a good file");
	assert.deepEqual(validateApps({ apps: {} }, file), [`${file}: apps must be a list`]);
	assert.deepEqual(validateApps({ integration: [] }, file), [`${file}: integration must be an object`]);
	write(main, bad);
	const open = openRefusal(wt, "web");
	assert.ok(open && /maxTrains/.test(open) && /uat/.test(open) && !/app api/.test(open), String(open));
	const out: string[] = [];
	const code = await run(["train", "check", "--accept", "none", "--app", "web"], { out: (t) => out.push(t), err: () => {}, stateDir: join(main, ".sb-state"), train: { cwd: wt } });
	assert.equal(code, 2);
	assert.deepEqual((JSON.parse(out.join("")) as { refusals: string[] }).refusals, [open], "train check refuses with the open's own words");
	rmSync(join(main, ".sb-state"), { recursive: true, force: true });
});
