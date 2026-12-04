import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { callControl } from "../src/server/socket.ts";
import { readRun } from "../src/server/towerrunstore.ts";
import { readTopic, topicsDir, writeTopic } from "../src/topic.ts";
import { fakeClock } from "./fake-clock.ts";
import { until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";

test("a fresh local run sees both earlier topic changes, their source and time, but no expired or foreign write", async (t) => {
	const world = new TowerWorld(); t.after(() => world.close()); world.setFlag(true);
	const now = Date.UTC(2026, 9, 1); world.towerClock = fakeClock(now);
	const s = await world.start(); await s.handle.ready;
	const ask = async (cmd: Record<string, unknown>) => {
		const { reply } = await callControl(s.handle.endpoint, world.record()!.secret, cmd as { cmd: string });
		assert.ok(reply); assert.equal(reply.ok, true, JSON.stringify(reply)); return reply as Record<string, unknown>;
	};
	await ask({ cmd: "ensure-tower", workspace: "wA" });
	const tower = world.client("sb-tower-wa")!, from = { id: "main-1", name: "editor" };
	world.herdr.addPane("wA:p71", "wA:t1").tokens.sb_role = "main";
	world.sessions.push({ ...from, herdrLocation: { status: "ok", workspace: { id: "wA", label: "Alpha" }, tab: { id: "wA:t1", label: "work" }, paneId: "wA:p71" } });
	const topic = { v: 1 as const, session: from.id, name: "editor", scope: "edit", repos: ["core"], by: "tower" as const, at: now };
	const dir = topicsDir(world.stateDir);
	writeTopic(dir, topic);
	for (const [session, tower, at] of [["old", "sb-tower-wa", now - 86400_001], ["foreign", "sb-tower-wb", now], ["legacy", "sb-tower-wa", now]] as const) writeFileSync(join(dir, `${session}.json`), JSON.stringify({ ...topic, session, tower, why: `${session} reason`, at }));
	const claim = async (n: number) => {
		await until(() => world.pis.size >= n, `run ${n} started`);
		const [id, pi] = [...world.pis.entries()][n - 1]!;
		await until(() => readRun(world.slot, "wA", id)?.pid, "pid recorded");
		return ask({ cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` });
	};
	tower.incoming(from, { id: "req-1", content: { text: "Please add notes and update the scope" } });
	const { token } = await claim(1);
	const { event } = await ask({ cmd: "run-poll", token, idle: true }), { id: turn } = event as { id: string };
	await ask({ cmd: "run-taken", token, id: turn });
	for (const args of [{ repos: ["core", "notes"], why: "edit the handbook" }, { scope: "handbook work", why: "clarify ownership" }]) await ask({ cmd: "run-tool", token, turn, tool: "tower_topic", args: { main: from.id, ...args } });
	await ask({ cmd: "run-done", token, note: "done" });
	world.live.delete([...world.pis.values()][0]!.pid);
	const latest = readTopic(dir, from.id)!;
	writeTopic(dir, { ...latest, scope: "main narrowed again", narrowed: now }); // keep the tower's history, even after the main overwrote the file
	writeTopic(dir, { ...latest, session: "successor" }); // without copying the old session's history or manufacturing a legacy tower stamp
	tower.incoming(from, { id: "req-2", content: { text: "What did the previous run do?" } });
	const brief = String((await claim(2)).brief);
	for (const fragment of [new Date(now).toISOString().slice(0, 16), "sb-tower-wa", "main-1", turn, "+notes", "edit the handbook", "handbook work", "clarify ownership", "legacy reason"]) assert.ok(brief.includes(fragment), `${fragment} absent: ${brief}`);
	assert.match(brief, new RegExp(`event ${turn} from main-1`));
	assert.doesNotMatch(brief, /old reason|foreign reason|successo/);
});
