import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { callControl } from "../src/server/socket.ts";
import { readTowerRuns } from "../src/server/towerruns.ts";
import { readQueue } from "../src/server/towerstore.ts";
import { type Running, until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";
import { slip } from "./train-fixtures.ts";

// Tower direct, Phase 3 (docs/specs/2026-12-02-tower-direct.md §7): the switch per kind, a train opened and closed by code, the car notices a coordinator could not be told, and the capacity `quota` without the tower's copy.

let world: TowerWorld;
let dir = "";
beforeEach(() => {
	world = new TowerWorld();
	world.setFlag(true);
	world.runTimers = { hold: 300 };
	dir = realpathSync(mkdtempSync(join(tmpdir(), "psb-direct3-")));
	mkdirSync(join(dir, ".straw-boss"));
	mkdirSync(join(dir, ".git"));
	writeFileSync(join(dir, ".straw-boss", "apps.json"), JSON.stringify({ integration: { project: "acme" }, apps: [{ name: "web", dir: "apps/web", integration: { base: "develop", stages: ["merge"] } }] }));
	world.herdr.workspace("wA").worktree = { checkout_path: dir };
});
afterEach(async () => {
	await world.close();
	rmSync(dir, { recursive: true, force: true });
});

type Reply = Record<string, unknown> & { ok: boolean; error?: string };
const ask = (r: Running, cmd: Record<string, unknown>) => callControl(r.handle.endpoint, world.record()!.secret, cmd as { cmd: string }).then((x) => x.reply as Reply);
const tower = () => world.client("sb-tower-wa")!;
const loc = (paneId: string, tab = "wA:t1") => ({ status: "ok", workspace: { id: "wA", label: "Alpha" }, tab: { id: tab, label: "work" }, paneId }) as never;
const COORD = { id: "main-1", name: "docs-main" };
const callTower = (from: { id: string; name: string }, text: string, why = "shared", extra = "") => `[straw net from="${from.name}" id=${from.id} role=main workspace=Alpha kind=call_tower scope=tower to=x reply=expected why=${why}${extra}] ${text}`;
const logLines = (event: string) => { try { return readFileSync(join(world.stateDir, "server.log"), "utf8").split("\n").filter((l) => l.includes(` ${event} `)); } catch { return []; } };

async function started() {
	const s = await world.start({ towers: { ...world.options().options.towers, cars: { noteForward() {}, noteTrain() {}, remoteOf: async () => undefined, appRemotesOf: async () => ({}), appNamesOf: async () => [] } as never } });
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	world.herdr.addPane("wA:p1", "wA:t1").tokens = { sb_role: "main" };
	world.sessions.push({ ...COORD, herdrLocation: loc("wA:p1") });
	return s;
}

// --- the switch per kind ---------------------------------------------------------------------------------------------------------------------------------------------------------

test("towerRuns.direct reads false and true as before, and an object turns each kind off by its own key, a missing key on", () => {
	const at = (direct: unknown) => {
		writeFileSync(join(world.stateDir, "config.json"), JSON.stringify({ towerRuns: direct === undefined ? {} : { direct } }));
		return readTowerRuns(world.stateDir).direct;
	};
	mkdirSync(world.stateDir, { recursive: true });
	assert.deepEqual(at(undefined), { slip: true, wait: true, route: true, train: true });
	assert.deepEqual(at(true), { slip: true, wait: true, route: true, train: true });
	assert.deepEqual(at(false), { slip: false, wait: false, route: false, train: false });
	assert.deepEqual(at({ slip: false }), { slip: false, wait: true, route: true, train: true });
	assert.deepEqual(at({ wait: false, train: false, route: "no" }), { slip: true, wait: false, route: true, train: false });
});

test("towerRuns.direct { slip: false }: a car slip is queued for the tower as before, while a device wait still goes by code", async () => {
	world.setDirect({ slip: false });
	await started();
	world.linkAnswers.set("device-resolve", (b) => (b.device === "abcdef" ? { ok: true, id: "d".repeat(26), short: "abcdef", label: "mac", team: "t1" } : { ok: false, error: "no" }));
	world.linkAnswers.set("send", (b) => ({ ok: true, text: "Sent.", details: { team: "t1", device: "d".repeat(26), id: "e".repeat(32), asked: b.awaitsReply !== undefined, waited: b.wait !== undefined } }));
	tower().incoming(COORD, { id: "m1", content: { text: callTower(COORD, slip({ coordinator: "main-1", accept: "none" })) } } as never);
	tower().incoming(COORD, { id: "w1", content: { text: callTower(COORD, "please merge", "blocked", " waits-on=abcdef waits-owner=work-on waits-what=\"merge !13\"") } } as never);
	await until(() => readQueue(world.slot, "wA").length === 1 && logLines("tower-direct").length === 1, "the slip queued and the wait sent");
	assert.equal(readQueue(world.slot, "wA")[0]!.note, undefined);
	assert.match(readQueue(world.slot, "wA")[0]!.text, /car: web/);
	assert.match(logLines("tower-direct")[0]!, /kind=wait from=main-1 outcome=delivered/);
});
