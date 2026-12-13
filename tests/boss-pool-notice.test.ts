import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { storeDirFor } from "@weihung1017/work-store";
import { bossPool } from "../src/pool/boss.ts";
import { claimItem, poolDir, poolKey, postItem, postItemOnce, preparePost, purgeItems, readItems, returnItem, storeOf, type PostInput } from "../src/pool/store.ts";
import { poolSent } from "../src/server/poolsent.ts";
import { repos } from "./topic-fixture.ts";

const DAY = 86_400_000, start = Date.parse("2026-12-12T12:00Z"), due = start + DAY;
const reminders = (out: string) => out.split("\n").filter(line => /finish, drop, or keep/i.test(line));
function rig(t: TestContext) {
	const r = repos(), dir = r.plain, key = poolKey(r.sb).key;
	t.after(() => rmSync(r.root, { recursive: true, force: true }));
	const run = (args = "", now = due, cwd = r.wt) => bossPool(args, dir, cwd, now);
	const input = { project: r.sb, by: "boss", now: start, task: { subject: "Review" } };
	const post = (opts: Partial<PostInput> = {}) => postItem(dir, { ...input, ...opts }).id;
	return { r, dir, key, run, input, post };
}

test("a personal post gets one reminder per item on the next project list, never a tracker or item change", t => {
	const { r, dir, key, run, input } = rig(t);
	assert.match(run("post Release notes", start), /^Posted/);
	assert.match(run(`post Parser --project ${r.sb}`, start, r.ttt), /^Posted/);
	const before = readItems(dir, key);
	assert.equal(before.length, 2);
	const id = before[0]!.id;
	postItemOnce(dir, preparePost({ ...input, project: r.ttt }, id)); // same id, different project
	assert.deepEqual(reminders(run("list", due - 1)), []);
	const first = run();
	assert.equal(reminders(first).length, 2, first);
	for (const it of before) assert.ok(reminders(first).some(line => line.includes(it.id) && /24 hours/.test(line)));
	assert.deepEqual(readItems(dir, key), before);
	assert.deepEqual(reminders(run(`list --project ${r.wt}`, due + DAY, r.ttt)), []);
	const other = run(`list --project ${r.ttt}`, due + DAY);
	assert.equal(reminders(other).length, 1, other);
	assert.ok(reminders(other)[0]!.includes(id));
	assert.deepEqual(reminders(run("", due + DAY, r.ttt)), []);
});

test("queue age starts at availability and survives claim; returning a reminded item does not reset it", t => {
	const { run, post, dir, key } = rig(t), until = start + 2 * DAY;
	const id = post({ until });
	assert.deepEqual(reminders(run("list", due)), []);
	assert.ok("item" in claimItem(dir, key, id, { by: "worker", now: until }));
	assert.deepEqual(reminders(run("", until + DAY - 1)), []);
	const listed = run("list", until + DAY);
	assert.match(listed, /claimed .*worker/);
	assert.equal(reminders(listed).length, 1, listed);
	returnItem(dir, key, id, { n: 1, now: until + DAY, why: "back" });
	assert.deepEqual(reminders(run("", until + 2 * DAY)), []);
});

test("no reminders for other posters, standing, ended, private, ticketed, disabled or tracker-bound work", t => {
	const { r, dir, post, run } = rig(t);
	for (const by of ["session:boss", "script:boss", "ttt"]) post({ by, name: "the boss" });
	post({ every: DAY });
	post({ task: { subject: "Already tracked", metadata: { ticket: "APP-1" } } });
	assert.match(run(`drop ${post()}`), /^Dropped/);
	const store = storeOf(r.sb);
	store.transact(post(), "pool", record => ({ ...record, local: { ...record.local, reach: "offered" } }));
	assert.deepEqual(reminders(run()), []);
	const id = post();
	writeFileSync(join(dir, "config.json"), JSON.stringify({ pool: { enabled: false } }));
	assert.deepEqual(reminders(run()), []);
	rmSync(join(dir, "config.json"));
	store.setBinding({ source: "linear", targets: ["APP"] });
	const list = run();
	assert.ok(list.includes(id));
	assert.deepEqual(reminders(list), []);
});

test("concurrent sessions share the receipt across restarts, even if the server saves an older journal", async t => {
	const { r, dir, post, run } = rig(t), id = post(), journal = poolSent(dir);
	journal.marks["other"] = start;
	await journal.save();
	const script = `import { bossPool } from ${JSON.stringify(new URL("../src/pool/boss.ts", import.meta.url).href)};
		process.stdout.write(bossPool('list', process.argv[1], process.argv[2], ${due}));`;
	const read = async (cwd: string) => (await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, dir, cwd], { timeout: 60_000 })).stdout;
	const lists = await Promise.all([read(r.wt), read(r.sb)]);
	for (const list of lists) assert.ok(list.includes(id), list);
	assert.equal(lists.flatMap(reminders).length, 1);
	assert.deepEqual(poolSent(dir).marks, journal.marks);
	await journal.save();
	assert.deepEqual(reminders(run()), []);
});

test("an unreadable binding neither hides the list nor consumes the reminder", t => {
	const { r, post, run } = rig(t), id = post(), file = join(storeDirFor(r.sb).dir, "store.json");
	const info = readFileSync(file);
	writeFileSync(file, "{");
	const listed = run();
	assert.ok(listed.includes(`${id} open`), listed);
	assert.deepEqual(reminders(listed), []);
	writeFileSync(file, info);
	assert.equal(reminders(run()).length, 1);
});

test("a receipt write error leaves the list readable and the next attempt eligible; the sweep retires the receipt", t => {
	const { dir, key, post, run } = rig(t), id = post(), folder = join(poolDir(dir, key), "boss-notices");
	writeFileSync(folder, "not a directory");
	const listed = run();
	assert.ok(listed.includes(`${id} open`), listed);
	assert.deepEqual(reminders(listed), []);
	rmSync(folder);
	assert.equal(reminders(run()).length, 1);
	assert.deepEqual(readdirSync(folder), [id]);
	assert.match(run(`drop ${id}`), /^Dropped/);
	purgeItems(dir, due + 8 * DAY);
	assert.deepEqual(readItems(dir, key), []);
	assert.deepEqual(readdirSync(folder), []);
});
