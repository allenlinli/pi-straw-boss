import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import timers from "node:timers/promises";
import { afterEach, test } from "node:test";
import { archiveCommand, archivedCodes } from "../src/server/archivecli.ts";
import { lockArchive } from "../src/server/archivelock.ts";
import { run } from "../src/server/cli.ts";
import { takeLock } from "../src/server/trainlock.ts";
import { archivePath, departurePath, leavingDir, liveFolder, noticeFile, offMarker } from "../src/train/archive.ts";
import { carsDir, trainboardDir, writeBoard } from "../src/train/board.ts";
import { carFileName } from "../src/train/cars.ts";
import { ago, archiver, boardOf, cleanStates, filesOf, HOUR, liveCodes, MIN, newState, NOW, plantCar, plantTrain, sha, step, Stopped } from "./train-archive-rig.ts";

// `train archive --off` beside a server that moves trains (docs/specs/2026-12-23-train-archive.md, "The way back"): whichever comes first, each train is whole in one place, and a train's archive file goes only when the train is whole in the live folder.

afterEach(cleanStates);
const A = "2026-11-20-a", B = "2026-11-20-b", one = sha(1);
/** One finished train, still live. */
function ended() {
	const dir = newState();
	plantTrain(dir, A, [one]);
	plantCar(dir, one, { end: "landed" });
	return { dir, before: filesOf(trainboardDir(dir)) };
}
interface Said { on: boolean; back: number; failed: { code: string; error: string }[]; busy?: string }
async function off(dir: string, waitMs?: number): Promise<{ exit: number } & Said> {
	const out: string[] = [], exit = await archiveCommand({ off: true, json: true }, { stateDir: dir, env: { HOME: dir }, out: (t) => out.push(t), ...(waitMs !== undefined ? { waitMs } : {}) });
	return { exit, ...JSON.parse(out.join("")) as Said };
}

test("the switch turned at a train's last look keeps the train live", async () => {
	const { dir, before } = ended();
	let looks = 0;
	const w = archiver(dir, { alive: () => (++looks === 3 && writeFileSync(offMarker(dir), ""), false) });
	assert.equal(await w.look(), 0);
	assert.equal(looks, 3, "once before the lock, once under it, and the last look, at which the switch was turned");
	assert.deepEqual([filesOf(trainboardDir(dir)), existsSync(join(leavingDir(dir, "acme"), A)), archivedCodes(dir)], [before, false, []]);
});

for (const at of ["written", "listed", "out", "departure", "cars"] as const) test(`--off that starts at step "${at}" of a move and does not wait loses nothing`, async () => {
	const { dir, before } = ended();
	let asked: ReturnType<typeof off> | undefined;
	const w = archiver(dir, { step: (name) => { if (name === at) asked = off(dir, 0); } });
	await w.look();
	const first = await asked!;
	assert.ok(first.exit === 0 || first.busy, "it put everything back, or says that a server is at work");
	if (first.exit) assert.equal((await off(dir)).exit, 0);
	assert.deepEqual([filesOf(trainboardDir(dir)), archivedCodes(dir), w.events().filter((e) => e === "train-archive-error")], [before, [], []]);
});

test("a train that a second server moved while this one was about to ask for the lock stays whole in the archive", async () => {
	const { dir, before } = ended(), url = new URL("../src/server/trainarchive.ts", import.meta.url).href;
	const other = `const { trainArchiver } = await import(${JSON.stringify(url)}); console.log(await trainArchiver({ stateDir: ${JSON.stringify(dir)}, now: () => ${NOW}, log() {}, alive: () => false, pause: async () => {} }).look());`;
	const moved: string[] = [], lifeOn = () => void (moved.length || moved.push(execFileSync(process.execPath, ["--input-type=module", "-e", other], { encoding: "utf8" }).trim()));
	const w = archiver(dir, { book: { lifeOn, viewOf: () => undefined } });
	assert.equal(await w.look(), 0);
	assert.deepEqual([moved, archivedCodes(dir), w.logs], [["1"], [{ project: "acme", codes: [A] }], []]);
	assert.deepEqual([(await off(dir)).back, filesOf(trainboardDir(dir))], [1, before]);
});

test("--off touches nothing while a server stays at work on the archive, and a server moves nothing while --off is at work", async () => {
	const { dir, before } = ended(), w = archiver(dir);
	assert.equal(await w.look(), 1);
	const kept = filesOf(join(dir, "trainarchive")), held = await lockArchive(dir);
	assert.ok(held.ok);
	const said = await off(dir, 0);
	assert.deepEqual([said.exit, said.back, said.busy], [1, 0, `the archive is in use by process ${process.pid}`]);
	assert.deepEqual([filesOf(trainboardDir(dir)), readFileSync(archivePath(dir, "acme", A), "utf8")], [{}, kept[join("acme", `${A}.json`)]]);
	held.release();
	assert.deepEqual([(await off(dir)).back, filesOf(trainboardDir(dir))], [1, before]);

	const next = ended(), v = archiver(next.dir), busy = await lockArchive(next.dir);
	assert.ok(busy.ok);
	assert.equal(await v.look(), 0);
	assert.deepEqual([filesOf(trainboardDir(next.dir)), v.logs.map((l) => l.facts.guard)], [next.before, ["lock"]]);
	busy.release();
	assert.equal(await v.look(), 1);
});

test("--off waits 30 seconds for the lock, asking ten times a second, and then gives up", async (t) => {
	for (const freed of [30_000, undefined]) {
		const { dir } = ended();
		assert.equal(await archiver(dir).look(), 1);
		const held = await lockArchive(dir);
		assert.ok(held.ok);
		let waited = 0;
		t.mock.method(timers, "setTimeout", async (ms: number) => { waited += ms; assert.equal(ms, 100); if (waited === freed) held.release(); });
		syncBuiltinESMExports();
		let said: Awaited<ReturnType<typeof off>>;
		try { said = await off(dir); } finally { t.mock.restoreAll(); syncBuiltinESMExports(); held.release(); }
		assert.deepEqual([waited, said.exit, said.back, said.busy !== undefined], freed ? [30_000, 0, 1, false] : [30_000, 1, 0, true]);
	}
});

test("a server leaves the rest of an earlier move alone while another process holds the lock", async () => {
	const { dir } = ended(), out = join(leavingDir(dir, "acme"), A);
	await archiver(dir, { step: (name) => { if (name === "out") throw new Stopped(); } }).look();
	const before = filesOf(dir), held = await lockArchive(dir);
	assert.ok(held.ok && existsSync(out));
	await archiver(dir).look();
	held.release();
	assert.deepEqual(filesOf(dir), before);
	await archiver(dir).look();
	assert.deepEqual([existsSync(out), filesOf(trainboardDir(dir))], [false, {}]);
});

test("--off deletes an archive file only while the train is whole in the live folder: one that another process takes away meanwhile stays in the archive", async (t) => {
	for (const taken of ["folder", "file", "car", "notice", "departure"] as const) {
		const { dir, before } = ended();
		plantTrain(dir, B, []);
		assert.equal(await archiver(dir).look(), 2);
		const live = liveFolder(dir, "acme", A), car = join(carsDir(dir, "acme"), carFileName("web", one)), lost = { folder: live, file: join(live, "board.json"), car, notice: noticeFile(car), departure: departurePath(dir, "acme", A) }[taken], aside = join(dir, "aside"), { rmSync } = fs;
		// B goes first; as its archive file is deleted, a process that knows no lock takes something of A.
		t.mock.method(fs, "rmSync", (...args: Parameters<typeof rmSync>) => { if (args[0] === archivePath(dir, "acme", B)) renameSync(lost, aside); return rmSync(...args); });
		syncBuiltinESMExports();
		let said: Awaited<ReturnType<typeof off>>;
		try { said = await off(dir); } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
		assert.deepEqual([said.exit, said.back, said.failed.map((f) => f.code), archivedCodes(dir)], [1, 1, [A], [{ project: "acme", codes: [A] }]], taken);
		assert.equal((await off(dir)).exit, 0);
		const now = filesOf(trainboardDir(dir));
		assert.deepEqual(Object.keys(before).filter((name) => now[name] !== before[name]), [], `${taken}: whole again from the archive`);
	}
});

test("the lock of a server that died is no hindrance", async () => {
	const { dir, before } = ended();
	await archiver(dir).look();
	assert.ok(takeLock(join(dir, "trainarchive", "lock~"), "archive", { train: "archive", step: 0, pid: 999_999, started: "never" }).ok);
	assert.deepEqual([(await off(dir, 0)).exit, filesOf(trainboardDir(dir))], [0, before]);
});

test("a car that two archived trains carried comes back in the life it lived last", async () => {
	const { dir } = ended(), w = archiver(dir);
	plantCar(dir, one, { end: "returned", at: ago(HOUR) });
	assert.equal(await w.look(), 1);
	plantTrain(dir, B, [one]);
	plantCar(dir, one, { end: "landed", train: B, at: ago(2 * MIN) });
	const car = join(carsDir(dir, "acme"), carFileName("web", one)), last = readFileSync(car, "utf8");
	assert.equal(await w.look(), 1);
	assert.deepEqual([(await off(dir)).back, readFileSync(car, "utf8"), liveCodes(dir)], [2, last, [A, B]]);
});

test("a file that was written as the train left comes back into a live folder that a session has made again; a train that lacks a file keeps its archive", async () => {
	const { dir } = ended(), live = liveFolder(dir, "acme", A), out = join(leavingDir(dir, "acme"), A);
	assert.equal(await archiver(dir).look(), 1);
	mkdirSync(out, { recursive: true });
	writeFileSync(join(out, "late.json"), "late");
	writeBoard(dir, boardOf(A, [one], { round: 2 }));
	assert.equal((await off(dir)).exit, 0);
	assert.deepEqual([readFileSync(join(live, "late.json"), "utf8"), existsSync(out), JSON.parse(readFileSync(join(live, "board.json"), "utf8")).round], ["late", false, 2]);

	const other = ended(), cars = carsDir(other.dir, "acme");
	assert.equal(await archiver(other.dir).look(), 1);
	renameSync(cars, `${cars}.was`);
	writeFileSync(cars, "no folder");
	const said = await off(other.dir);
	assert.deepEqual([said.exit, said.back, said.failed.map((f) => f.code), archivedCodes(other.dir)], [1, 0, [A], [{ project: "acme", codes: [A] }]]);
});

test("more cars put back than `train end` reads do not push out the cars of an open train", async () => {
	const dir = newState(), OPEN = "2026-11-20-z", car = sha(900), cars = carsDir(dir, "acme"), old = (n: number) => `2026-11-19-${String.fromCharCode(97 + n)}`;
	const at = (head: string, time: string) => utimesSync(join(cars, carFileName("web", head)), new Date(time), new Date(time));
	for (let n = 0; n < 9; n++) {
		const heads = Array.from({ length: 30 }, (_, i) => sha(n * 30 + i + 1));
		plantTrain(dir, old(n), heads);
		for (const head of heads) (plantCar(dir, head, { end: "landed", train: old(n) }), at(head, ago(4 * MIN)));
	}
	plantTrain(dir, OPEN, [car], { updated: ago(HOUR), steps: [step(1, "merge", "completed", { outcome: "passed" }), step(2, "land", "pending")] });
	plantCar(dir, car, { train: OPEN });
	at(car, ago(3 * MIN));
	const said = async () => {
		const out: string[] = [], err: string[] = [];
		assert.equal(await run(["train", "end", "--project", "acme", "--train", OPEN, "--outcome", "landed", "--commit", sha(99), "--reason", "lost", "--evidence", "e"], { out: (t) => out.push(t), err: (t) => err.push(t), stateDir: dir, train: { now: () => NOW, alive: () => false, user: "t" } }), 0, err.join(""));
		rmSync(join(liveFolder(dir, "acme", OPEN), "end.json"));
		return (JSON.parse(out.join("")) as { cars: { ticket: string }[] }).cars.map((c) => c.ticket);
	};
	assert.deepEqual(await said(), ["T-900"]);
	assert.equal(await archiver(dir).look(), 9);
	assert.equal((await off(dir)).back, 9);
	assert.deepEqual(await said(), ["T-900"]);
});

test("a server that died between a car's notice and the car as it removed them leaves nothing `--off` cannot put back", async (t) => {
	const { dir, before } = ended(), car = join(carsDir(dir, "acme"), carFileName("web", one)), { rmSync: rm } = fs;
	t.mock.method(fs, "rmSync", (...args: Parameters<typeof rm>) => { if (args[0] === car) throw new Error("stopped"); return rm(...args); });
	syncBuiltinESMExports();
	try { assert.equal(await archiver(dir).look(), 0); } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
	assert.deepEqual([existsSync(car), existsSync(noticeFile(car))], [true, false]);
	const said = await off(dir);
	assert.deepEqual([said.exit, said.failed, filesOf(trainboardDir(dir))], [0, [], before]);
});

test("a car that an older train landed after a newer one gave it back comes back landed: the train archived last goes first", async () => {
	const { dir } = ended(), car = join(carsDir(dir, "acme"), carFileName("web", one));
	let now = NOW;
	const w = archiver(dir, { at: () => now });
	rmSync(liveFolder(dir, "acme", A), { recursive: true });
	plantTrain(dir, B, [one]);
	plantCar(dir, one, { end: "returned", train: B, at: ago(HOUR) });
	assert.equal(await w.look(), 1);
	plantTrain(dir, A, [one]);
	plantCar(dir, one, { end: "landed", at: ago(2 * MIN) });
	const last = readFileSync(car, "utf8");
	now += MIN;
	assert.equal(await w.look(), 1);
	assert.deepEqual([(await off(dir)).back, readFileSync(car, "utf8")], [2, last]);
});
