import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { STALE_MS } from "../src/heavyslots.ts";
import { checkout, head, rig } from "./heavyinflight-rig.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);
function crashed(t: TestContext, count: number) {
	const base = mkdtempSync(join(process.env.SB_TEST_ROOT!, "orphan-")), folder = join(base, "locks", "heavy", "inflight");
	const clock = { wall: Date.UTC(2026, 11, 17) }, g = rig(base, undefined, () => clock.wall);
	t.after(async () => { await g.shutdown(); rmSync(base, { recursive: true, force: true }); });
	const crash = spawnSync(process.execPath, ["--input-type=module", "-e", `
		import { rig } from "./tests/heavyinflight-rig.ts";
		const g = rig(process.argv[1], undefined, () => Number(process.argv[2]));
		for (let i = 0; i < Number(process.argv[3]); i++) await g.call("old-" + i, {}, "MonitorCreate", "npm test -- " + i);
		process.exit(7);
	`, base, String(clock.wall), String(count)], { encoding: "utf8" });
	assert.equal(crash.status, 7, crash.stderr);
	assert.equal(readdirSync(folder).length, count);
	const file = (i: number) => join(folder, `${hash(`${checkout}\0${head}\0npm test -- ${i}`)}.json`);
	const temp = (i: number) => join(folder, `.${JSON.parse(readFileSync(file(i), "utf8")).token}.tmp`);
	const probe = async () => {
		assert.equal((await g.call("probe", {}, "MonitorCreate")).result, undefined);
		await g.end("probe", true, "MonitorCreate");
	};
	return { g, clock, file, temp, folder, probe };
}

test("unrelated reservations retire old crashed generations in batches, including complete publish temporaries", { skip: !process.getuid }, async t => {
	const { file, temp, clock, folder, probe } = crashed(t, 24);
	renameSync(file(0), temp(0)); // crash before link
	linkSync(file(1), temp(1)); // crash immediately after link
	await probe();
	assert.equal(readdirSync(folder).length, 25, "not obsolete yet");
	clock.wall += STALE_MS + 1;
	await probe();
	const left = readdirSync(folder).length;
	assert.ok(left > 0 && left < 25, `bounded progress, ${left} left`);
	for (let i = 0; i < 8; i++) await probe();
	assert.deepEqual(readdirSync(folder), []);
});

test("an orphan sweep skips live, ambiguous, foreign and busy entries, then reclaims only a proven dead owner", { skip: !process.getuid }, async t => {
	const { g, file, clock, folder, probe } = crashed(t, 6);
	await g.call("live", {}, "MonitorCreate", "npm test -- live");
	const raw = readFileSync(file(0), "utf8"), lock = new DatabaseSync(join(folder, hash(raw) + ".db"));
	lock.exec("BEGIN IMMEDIATE");
	try {
		writeFileSync(file(1), "{");
		writeFileSync(file(2), raw); // valid content under the wrong name
		writeFileSync(file(3), JSON.stringify({ ...JSON.parse(readFileSync(file(3), "utf8")), pid: 2 ** 40 })); // not ESRCH
		linkSync(file(4), join(folder, "foreign"));
		const target = join(folder, "target");
		renameSync(file(5), target);
		symlinkSync(target, file(5));
		for (const i of [1, 2, 3]) utimesSync(file(i), clock.wall / 1000, clock.wall / 1000);
		writeFileSync(join(folder, `${"a".repeat(32)}.db`), ""); // no associated generation
		writeFileSync(join(folder, `.${"b".repeat(24)}.tmp`), raw, { mode: 0o600 });
		utimesSync(join(folder, `.${"b".repeat(24)}.tmp`), clock.wall / 1000, clock.wall / 1000);
		clock.wall += 50 * STALE_MS;
		const before = readdirSync(folder);
		await probe();
		assert.deepEqual(readdirSync(folder), before);
	} finally { lock.close(); }
	await probe();
	assert.equal(existsSync(file(0)), false, "the crashed run, no longer locked");
	assert.equal(existsSync(join(folder, hash(raw) + ".db")), false, "its retirement lock");
});

test("a sweep racing takeover never retires the replacement", { skip: !process.getuid }, async t => {
	const { g, file, clock, probe } = crashed(t, 1);
	clock.wall += STALE_MS + 1;
	const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs"), read = fs.readFileSync;
	let replaced = false, other: ReturnType<typeof g.call> | undefined;
	t.mock.method(fs, "readFileSync", (fd: number, enc: "utf8") => {
		const raw = read(fd, enc);
		if (!replaced && raw.includes('"toolCallId":"old-0"')) {
			replaced = true;
			other = g.call("new", {}, "MonitorCreate", "npm test -- 0");
		}
		return raw;
	});
	syncBuiltinESMExports();
	try { await probe(); }
	finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
	assert.ok(other, "a different key must inspect the crashed generation");
	assert.equal((await other).result, undefined);
	assert.equal(JSON.parse(readFileSync(file(0), "utf8")).toolCallId, "new");
	assert.equal((await g.call("late", {}, "MonitorCreate", "npm test -- 0")).result?.block, true);
});
