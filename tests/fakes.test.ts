import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { wrapPath } from "../src/wraprecord.ts";
import { until, World } from "./fakes.ts";

// Every World made a state directory and never removed it: hundreds of /tmp/psb-state-test-* directories per test run.
test("a World removes its state directory when the process that made it exits", () => {
	const fakes = new URL("./fakes.ts", import.meta.url).href;
	const script = `const { World } = await import(${JSON.stringify(fakes)}); const worlds = [new World(), new World()]; console.log(JSON.stringify(worlds.map((w) => w.stateDir)));`;
	const dirs: string[] = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }));
	assert.equal(dirs.length, 2);
	for (const dir of dirs) assert.equal(existsSync(dir), false, `${dir} is gone after the process exited`);
});

test("stopAll waits for a wrap's quit: its marker cannot recreate the world's roles directory", async () => {
	const world = new World(), tower = world.tower("tower-wA", "wA:t9", "wA:p9");
	await tower.start();
	const policy = { read: () => JSON.stringify({ unattended: true }), stat: () => ({ uid: 0, symlink: false }), writable: () => false };
	const main = world.agent({ id: "main-1", pane: "wA:p1", tab: "wA:t1", deps: { link: { policy } } });
	await main.start();
	await main.promote();
	const marker = wrapPath(world.stateDir, main.id), gate = Promise.withResolvers<void>(), fire = main.fire.bind(main);
	main.fire = async (type, event) => {
		if (type === "session_shutdown") await gate.promise;
		await fire(type, event);
	};
	await main.tool("boss_wrap", { summary: "Done.", delivery: { state: "not-needed", evidence: "nothing ships from this test" } });
	await until(() => main.stopped, "wrap requested the quit");
	await tower.stop();
	let marked = false;
	world.stoppers.push(async () => { marked = existsSync(marker); });
	const reset = world.stopAll();
	setImmediate(gate.resolve); // both stops have been requested; let the original shutdown write the marker
	await reset;
	await until(() => world.gone.has(main.id), "wrap shutdown finished");
	assert.equal(existsSync(marker), false, "the late quit wrote a role marker after cleanup");
	assert.equal(marked, true, "the marker was written before the world stopped its services");
	assert.equal(existsSync(world.stateDir), false);
});
