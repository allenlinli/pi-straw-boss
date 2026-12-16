import assert from "node:assert/strict";
import { test } from "node:test";
import { restart, timersFor, waitReady } from "../src/server/client.ts";
import { FRESH_MS, readRecord, restartingFresh, writeRecord } from "../src/server/record.ts";
import { ServerWorld, until } from "./server-world.ts";

const timers = timersFor("linux"), start = Date.now();
const at = (ms: number) => new Date(start + ms).toISOString();

// Advance the shared clock at the requester's first look after the server recorded the restart,
// then again during spawn. Neither waiting for exit nor waiting for hello wrote the initial mark.
for (const { reply, alive, spawn, exitSince, readySince } of [
	{ reply: 0, alive: true, spawn: 0, exitSince: 0, readySince: 0 },
	{ reply: 1999, alive: true, spawn: 0, exitSince: 0, readySince: 0 },
	{ reply: 2000, alive: true, spawn: 0, exitSince: 2000, readySince: 2000 },
	{ reply: 2500, alive: false, spawn: 0, exitSince: undefined, readySince: 2500 },
	{ reply: 1800, alive: true, spawn: 200, exitSince: 0, readySince: 2000 },
	{ reply: 2500, alive: true, spawn: 1999, exitSince: 2500, readySince: 2500 },
	{ reply: 2500, alive: true, spawn: 2000, exitSince: 2500, readySince: 4500 },
]) test(`restart clock: reply at ${reply} ms, old process alive: ${alive}, spawn takes ${spawn} ms`, async () => {
	const world = new ServerWorld(), release = world.holdSpawn();
	let elapsed = 0, accepted = false, running = true;
	const now = () => start + elapsed, reason = "handoff clock";
	try {
		const old = await world.start({ now, touchMs: timers.touch });
		assert.ok(await old.handle.ready);
		const owner = world.record()!;
		const ctx = world.ctx({ timers, now: () => {
			if (!accepted && world.record()?.restarting?.reason === reason) {
				accepted = true;
				elapsed = reply;
				running = alive;
			}
			return now();
		} });
		const isAlive = ctx.alive, launch = ctx.spawn, sleep = ctx.sleep;
		ctx.alive = (pid) => pid === old.pid ? running : isAlive(pid);
		ctx.spawn = (spec) => {
			elapsed += spawn;
			return launch(spec);
		};
		let exitMark: string | undefined, readyMark: string | undefined;
		ctx.sleep = async (ms, signal) => {
			if (accepted && running && ms === 50) {
				exitMark = world.record()?.restarting?.since;
				await old.handle.done;
				running = false;
				return;
			}
			if (ms !== 100 || !world.spawned.length || readyMark) return sleep(ms, signal);
			await old.handle.done;
			const before = world.record()!;
			assert.equal(before.pid, owner.pid);
			assert.equal(before.secret, owner.secret);
			assert.ok(restartingFresh(before, now()));
			readyMark = before.restarting!.since;
			assert.deepEqual(before.restarting, { began: at(0), since: readyMark, reason, by: ctx.by });
			release();
			await until(() => world.running[1], "replacement server");
			await world.running[1]!.handle.ready;
		};
		const result = await restart(ctx, { reason });
		assert.equal(result.server, "restarted");
		assert.notEqual(result.record.pid, old.pid);
		assert.equal(exitMark, exitSince === undefined ? undefined : at(exitSince), "before the first exit wait");
		assert.equal(readyMark, at(readySince), "before the first ready wait");
	} finally {
		release();
		await world.close();
	}
});

// A first probe can already see a replacement's startup mark, even with the same began.
for (const change of ["pid", "secret", "began", "invalid", "future", "stale", "missing", "exited", "deadline"]) {
	test(`a due first probe leaves the record alone: ${change}`, async () => {
		const world = new ServerWorld();
		try {
			const server = await world.start({ now: () => start });
			await server.handle.ready;
			await server.handle.shutdown(0);
			const old = world.record()!, began = at(0), since = change === "invalid" ? "invalid" : change === "future" ? at(5000) : change === "stale" ? at(-FRESH_MS) : began;
			const record = { ...old, pid: old.pid + Number(change === "pid"), secret: change === "secret" ? "other" : old.secret,
				restarting: change === "missing" ? undefined : { began: change === "began" ? at(1) : began, since, by: "test", reason: "probe" } };
			writeRecord(world.slot, record);
			const before = readRecord(world.slot);
			let elapsed = timers.touch;
			const ctx = world.ctx({ timers, now: () => start + elapsed, sleep: async () => { elapsed += 100; } });
			await waitReady(ctx, 100, { old, began, exited: change === "exited" ? Promise.resolve(1) : undefined, deadline: change === "deadline" ? ctx.now() : undefined });
			assert.deepEqual(world.record(), before);
		} finally {
			await world.close();
		}
	});
}
