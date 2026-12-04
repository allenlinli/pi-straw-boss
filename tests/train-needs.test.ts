import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { run } from "../src/server/cli.ts";
import { checkSlip, parseSlip } from "../src/train/accept.ts";
import { compareSemver } from "../src/train/needs.ts";
import { fetchVersion, type Fetched, needsCheck, type VersionSource } from "../src/train/needscheck.ts";
import { COORD, INTEG } from "./train-car-rig.ts";
import { CODE, SHA_A, type Json } from "./train-fixtures.ts";
import { cleanup, forwardEntry, rig, slipBlock } from "./train-guard-rig.ts";

// A car that needs another app's version deployed first (todo #254): `needs: <app>@<semver>`, repeatable, read by the slip's parse, `train check`, and the integrator's departure, against the version source of the needed app's
// auto target in apps.json. No source fails closed; a lower version, or one that cannot be read now, holds the car.

afterEach(() => cleanup());

const SOURCE = { mode: "auto", version: { url: "https://api.example.test/meta", path: "meta.version" } };
const APPS = (api: Json = { targets: { sandbox: SOURCE, stage: "strict" } }) => JSON.stringify({ apps: [{ name: "web", dir: "web", integration: { base: "develop", stages: ["merge"] } }, { name: "api", dir: "api", integration: { base: "develop", stages: ["merge", "deploy"], ...api } }] });
test("command version source runs in checkout with env, once per check", async () => {
	const version = { argv: [process.execPath, "-e", "require('fs').appendFileSync('reads','x');console.log(JSON.stringify({meta:{version:process.env.V}}))"], env: { V: "1.2.3" }, path: "meta.version", timeoutSec: 30 };
	const r = rig({ main: true, train: false, apps: APPS({ targets: { stage: { mode: "auto", version } } }) });
	const slips = ["A", "B"].map(car => ({ car, needs: [{ app: "api", version: "1.2.3" }] }));
	for (const expected of ["x", "xx"]) {
		assert.deepEqual(await needsCheck(slips, r.cwd, fetchVersion), { refusals: [], held: [] });
		assert.equal(readFileSync(join(r.cwd, "reads"), "utf8"), expected);
	}
	for (const invalid of [{argv: []}, {argv: [3]}, {url: "https://example.test"}, {env: {V: 3}}, ...[0, 61, 1.5, "30"].map(timeoutSec => ({timeoutSec}))]) {
		writeFileSync(join(r.cwd, ".straw-boss", "apps.json"), APPS({targets: {stage: {mode: "auto", version: {...version, ...invalid}}}}));
		assert.equal((await needsCheck(slips, r.cwd, fetchVersion)).refusals.length, 2);
	}
});

test("needs selects the apps.json name, not the checkout directory or target", async () => {
	const r = rig({ main: true, train: false, apps: APPS().replace('"dir":"api"', '"dir":"backend"') });
	for (const app of ["api", "backend", "sandbox"]) {
		const got = await needsCheck([{ car: "A", needs: [{ app, version: "1.2.3" }] }], r.cwd, answering({ version: "1.2.3" }).read);
		assert.equal(got.refusals.length, app === "api" ? 0 : 1);
	}
});

test("URL source refuses redirects and oversized declared or streamed bodies", async t => {
	const source = { target: "stage", url: "https://example.test/meta", path: "version" };
	let response: Response;
	const stub = t.mock.method(globalThis, "fetch", async () => response);
	for (const declared of [true, false]) {
		response = new Response('{"version":"1.2.3"}' + (declared ? '' : ' '.repeat(1_000_000)), {headers: declared ? {'content-length': '1000001'} : {}});
		assert.match(JSON.stringify(await fetchVersion(source)), /exceeds/);
	}
	assert.ok(["manual", "error"].includes(stub.mock.calls[0]!.arguments[1]!.redirect!));
});

const NEEDY = slipBlock({ accept: "none", needs: "api@1.66.0" });
const answering = (got: Fetched) => { const asked: VersionSource[] = []; return { asked, read: async (s: VersionSource) => (asked.push(s), got) }; };

test("todo #254: needs: is a slip field, repeatable, one app each in <app>@<semver>; a bad one, the car's own app, an app twice, and a needs-<app>: key are refused with the way to write it", () => {
	const two = `${NEEDY}\nneeds: auth@2.0.0-beta.3`;
	assert.deepEqual(parseSlip(two).problems, []);
	assert.deepEqual(checkSlip(two, { appAccept: [] }), []);
	const refused = (extra: string) => parseSlip(`${slipBlock({ accept: "none" })}\n${extra}`).problems.join("\n");
	assert.match(refused("needs: api"), /needs: "api" is not <app>@<semver>/);
	assert.match(refused("needs: api@1.66"), /"1\.66" is not a semver/);
	assert.match(refused("needs: web@1.0.0"), /the car's own app web is no need/);
	assert.match(refused("needs: api@1.0.0\nneeds: api@1.1.0"), /app api twice/);
	assert.doesNotMatch(refused("needs: api@1.0.0\nneeds: auth@1.1.0"), /twice/);
	assert.match(refused("needs-v3: 1.66.0"), /needs-v3 is not a slip field: write needs: <app>@<semver> \(needs: v3@1\.66\.0\)/);
	assert.ok(compareSemver("1.66.0", "1.66.0-beta.9") > 0 && compareSemver("1.66.0-beta.10", "1.66.0-beta.9") > 0 && compareSemver("v1.65.2", "1.66.0") < 0 && compareSemver("1.66.0+abc", "1.66.0") === 0);
});

test("todo #254: the check reads the needed app's auto target: lower is held, equal or later passes, unreadable is held, and an app with no version source fails closed", async () => {
	const r = rig({ main: true, train: false, apps: APPS() });
	const needs = [{ car: "T-15", needs: [{ app: "api", version: "1.66.0" }] }];
	const lower = answering({ version: "1.65.2" });
	assert.deepEqual(await needsCheck(needs, r.cwd, lower.read), { refusals: [], held: ["sb: held: car T-15 needs api@1.66.0; sandbox runs 1.65.2: it waits until api 1.66.0 or later is deployed there"] });
	assert.deepEqual(lower.asked, [{ target: "sandbox", url: SOURCE.version.url, path: "meta.version" }], "only the auto target with a source is read");
	assert.deepEqual(await needsCheck(needs, r.cwd, answering({ version: "1.66.1" }).read), { refusals: [], held: [] });
	const down = await needsCheck(needs, r.cwd, answering({ error: "getaddrinfo ENOTFOUND api.example.test" }).read);
	assert.match(down.held[0]!, /^sb: held: car T-15 needs api@1\.66\.0, and the version on sandbox cannot be read now \(getaddrinfo ENOTFOUND/);
	writeFileSync(join(r.cwd, ".straw-boss", "apps.json"), APPS({ targets: { sandbox: "auto" } }));
	const none = await needsCheck(needs, r.cwd, answering({ version: "9.9.9" }).read);
	assert.deepEqual(none.held, []);
	assert.match(none.refusals[0]!, /^sb: car T-15 needs api@1\.66\.0: app api has no auto target with a version source in .*apps\.json/);
});

test("todo #254: train check holds a needy slip with exit 3 and the hold in held, passes it once the target runs the version, and refuses a needs of an app without a source", async () => {
	const r = rig({ main: true, train: false, apps: APPS() });
	const file = join(r.root, "slip.txt");
	writeFileSync(file, NEEDY);
	const go = async (got: Fetched) => {
		const out: string[] = [];
		const code = await run(["train", "check", "--accept", "none", "--slip", file, "--app", "web"], { out: (t) => out.push(t), err: () => {}, stateDir: r.stateDir, train: { cwd: r.cwd, hasCommit: () => true, remoteTip: () => ({ sha: SHA_A }), versions: answering(got).read } });
		return { code, ...(JSON.parse(out.join("")) as { ok: boolean; refusals: string[]; held?: string[] }) };
	};
	const held = await go({ version: "1.65.0" });
	assert.equal(held.code, 3);
	assert.equal(held.ok, false);
	assert.deepEqual(held.refusals, []);
	assert.match(held.held![0]!, /^sb: held: car T-15 needs api@1\.66\.0; sandbox runs 1\.65\.0/);
	assert.deepEqual(await go({ version: "1.66.0" }), { code: 0, ok: true, refusals: [] }, "a passing check reads as before: no held field");
	writeFileSync(join(r.cwd, ".straw-boss", "apps.json"), APPS({}));
	const refused = await go({ version: "1.66.0" });
	assert.equal(refused.code, 2);
	assert.match(refused.refusals[0]!, /app api has no auto target with a version source/);
});

test("todo #254: the integrator's departure holds a manifest whose car needs a version not yet deployed, and sends it once the target runs it", async () => {
	let got: Fetched = { version: "1.65.0" };
	const r = rig({ main: true, train: false, apps: APPS(), cars: { views: [] }, versions: async () => got });
	r.entries.push(forwardEntry(COORD, NEEDY));
	const car = { tickets: ["T-15"], branch: "fix/t-15", head: SHA_A, coordinator: COORD, departs: "next", accept: "none" };
	assert.equal((await r.create({ v: 1, project: "acme", app: "web", train: CODE, kind: "train", spec: { cars: [car] } })).ok, true);
	const call = async () => {
		const input: Json = { why: "shared", message: `train:\n  project: acme\n  app: web\n  code: ${CODE}\n  base: develop\n  integrator: ${INTEG}\n` };
		const out = await r.fire("tool_call", { toolName: "call_tower", toolCallId: "ct1", input });
		return out?.block === true ? String(out.reason) : undefined;
	};
	assert.match(String(await call()), /^sb: held: car T-15 needs api@1\.66\.0; sandbox runs 1\.65\.0[^]*take the car off the train todo, or call again once it is deployed/);
	got = { error: "connect ECONNREFUSED" };
	assert.match(String(await call()), /^sb: held: car T-15 needs api@1\.66\.0, and the version on sandbox cannot be read now/);
	got = { version: "1.66.0" };
	assert.equal(await call(), undefined);
});
