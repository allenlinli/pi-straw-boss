import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { recordPath } from "../src/roles.ts";
import { linkEnds } from "../src/server/linkends.ts";
import { runTrain } from "../src/server/traincmds.ts";
import { carsDir } from "../src/train/board.ts";
import { carFileName, emptyCar, type StateEntry } from "../src/train/cars.ts";
import { ago, archiver, cleanStates, HOUR, MIN, newState, NOW, plantCar, plantTrain, sha } from "./train-archive-rig.ts";

// docs/specs/2026-12-23-car-settle.md, "Moving over": today's waits are moved once, by the same code that moves tomorrow's; `train waits` says first what it would do.

after(cleanStates);
const MAIN = "01a29c65-0000-7000-8000-000000000001", T = "t_k7wrx2jzfq", T2 = "t_abcdefgh23", T3 = "t_abcdefgh24", T4 = "t_abcdefgh25", CODE = "2026-11-19-a";
const by = { session: "integ-1", name: "integ web", role: "main" as const };
type Json = Record<string, unknown>;
function car(dir: string, head: string, ticket: string, states: [string, number, Json?][], over: Json = {}) {
	const file = { ...emptyCar({ project: "acme", app: "web", tickets: [ticket], branch: ticket, head, coordinator: MAIN }), ...over };
	file.states = states.map(([state, min, more]) => ({ state, at: ago(min * MIN), by, ...(state === "received" ? { train: CODE, departs: "next" } : state === "landed" ? { version: "1.68.0", commit: "9".repeat(40) } : { reason: "gate red" }), ...more })) as StateEntry[];
	mkdirSync(carsDir(dir, "acme"), { recursive: true });
	writeFileSync(join(carsDir(dir, "acme"), carFileName("web", head)), JSON.stringify(file));
}
/** A main's session file with its todo list, and the role record that names it. */
function main(dir: string, id: string, tasks: Json[], record: Json = {}) {
	const folder = mkdtempSync(join(dir, "sessions-")), file = join(folder, `2026-11-20_${id}.jsonl`);
	writeFileSync(file, [{ type: "session", id, cwd: "/w" }, { type: "custom", id: "e1", parentId: null, customType: "todo/v1", data: { v: 1, tasks, nextId: 99 } }].map((l) => JSON.stringify(l)).join("\n") + "\n");
	mkdirSync(join(dir, "roles"), { recursive: true });
	writeFileSync(recordPath(dir, file), JSON.stringify({ role: "main", pane: "p1", tab: "t1", workspace: "wA", file, at: NOW, ...record }));
	return file;
}
async function waits(dir: string, flags: Record<string, true> = {}) {
	const out: string[] = [];
	const code = await runTrain({ sub: "waits", ...flags }, { out: (t) => void out.push(t), err: (t) => void out.push(t), env: {}, stateDir: dir, now: () => NOW });
	return { code, text: out.join("") };
}

test("the end of a car the book has let go is still found: in its file, then in the archive; one that came back is no landing", async () => {
	const dir = newState(), [live, old, back] = [sha(1), sha(2), sha(3)];
	car(dir, live, "MP-1", [["received", 90], ["landed", 60]]);
	car(dir, back, "MP-3", [["received", 90], ["returned", 60]]);
	plantTrain(dir, CODE, [old]); plantCar(dir, old, { end: "landed", told: "delivered", train: CODE, at: ago(3 * HOUR) });
	await archiver(dir).look();
	let asked = NOW;
	const ends = linkEnds(dir, () => [], () => asked);
	assert.deepEqual(await ends(`car:${live.slice(0, 13)}`), { line: "landed 1.68.0 @ 999999999", at: ago(60 * MIN) });
	assert.deepEqual([(await ends(`car:${old}`))?.at, /^landed/.test((await ends(`car:${old}`))?.line ?? "")], [ago(3 * HOUR), true]);
	assert.deepEqual([await ends(`car:${back}`), await ends(`car:${sha(9)}`)], [undefined, undefined]);
	assert.match((await ends(`train:${CODE}`))?.line ?? "", /^train 1119a ended/);
	car(dir, back, "MP-3", [["received", 90], ["landed", 1]]);
	assert.equal(await ends(`car:${back}`), undefined, "looked for once a minute");
	asked += MIN;
	assert.equal((await ends(`car:${back}`))?.at, ago(MIN));
});

test("train waits: what the first start would move, by main; it writes nothing", async () => {
	const dir = newState(), [gone, rides, home] = [sha(1), sha(2), sha(3)];
	car(dir, gone, "MP-1", [["received", 90], ["landed", 60]]);
	car(dir, rides, "MP-2", [["received", 30]]);
	car(dir, home, "MP-3", [["received", 90], ["returned", 60]]);
	const file = main(dir, MAIN, [
		{ id: 1, uid: T, subject: "MP-1 close the ticket", status: "in_progress", metadata: { waitsOn: `car:${gone}` } },
		{ id: 2, uid: T2, subject: "MP-2 send the car", status: "in_progress", metadata: { waitsOn: `car:${rides.slice(0, 13)}` } },
		{ id: 3, uid: T3, subject: "bump the pin", status: "pending", metadata: { waitsOn: `car:${rides} time:2026-12-30T00:00:00Z` } },
		{ id: 4, uid: T4, subject: "unrelated", status: "pending" },
	]);
	main(dir, "01a29c65-0000-7000-8000-000000000002", [{ id: 1, uid: T, subject: "x", status: "pending", metadata: { waitsOn: `car:${gone}` } }], { ended: { at: NOW, reason: "quit" } });
	const before = [readFileSync(file, "utf8"), readdirSync(dir).sort().join()], { code, text } = await waits(dir);
	assert.equal(code, 0);
	assert.match(text, /^1 main has todos to move; nothing is written\./);
	assert.match(text, /main 01a29c65-0000-7000-8000-000000000001/);
	assert.match(text, /#1 «MP-1 close the ticket» can go on: .*landed 1\.68\.0 @ 999999999/);
	assert.match(text, /#2 «MP-2 send the car» is handed over: train 1119a, car MP-2/);
	assert.doesNotMatch(text, /#3|#4|000000000002/);
	assert.deepEqual([readFileSync(file, "utf8"), readdirSync(dir).sort().join()], before);
	const json = JSON.parse((await waits(dir, { json: true })).text) as { mains: { session: string; moves: { event: string; todo: number }[] }[] };
	assert.deepEqual(json.mains.map((m) => [m.session, m.moves.map((x) => [x.event, x.todo])]), [[MAIN, [["todo:hand-over", 2], ["todo:settle", 1]]]]);
});

test("settle5-F005 train waits reads every car, however many newer ones there are", async () => {
	const dir = newState(), old = sha(1);
	car(dir, old, "MP-1", [["received", 900]]);
	utimesSync(join(carsDir(dir, "acme"), carFileName("web", old)), 1, 1);
	for (let i = 2; i < 302; i++) car(dir, sha(i), `MP-${i}`, [["received", 90], ["landed", 60]]);
	main(dir, MAIN, [{ id: 1, uid: T, subject: "MP-1 send the car", status: "in_progress", metadata: { waitsOn: `car:${old}` } }]);
	const { text } = await waits(dir);
	assert.match(text, /#1 «MP-1 send the car» is handed over/);
	assert.doesNotMatch(text, /Not every car/);
});

test("train waits: nothing to move, and a list that does not read", async () => {
	const dir = newState();
	main(dir, MAIN, [{ id: 1, uid: T, subject: "x", status: "pending" }]);
	assert.match((await waits(dir)).text, /^0 mains have todos to move/);
});
