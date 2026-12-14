import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ownerLines, type OwnerAnswer } from "../src/owner.ts";
import { lookupOwners, type OwnerDeps } from "../src/ownersources.ts";
import { type CarBook, type ForwardRecord } from "../src/server/carbook.ts";
import { FORWARD_KEEP_MS } from "../src/server/carkeep.ts";
import { answerForPeer } from "../src/server/ownerops.ts";
import { type Board, type BoardEnd, STALE_MS, validateBoard, validateYard, type YardTrain } from "../src/train/board.ts";
import { type CarFile, type StateEntry } from "../src/train/cars.ts";
import { CODE, SHA_A, SHA_B } from "./train-fixtures.ts";

const now = Date.parse("2026-11-07T08:00:00Z"), iso = (ms: number) => new Date(ms).toISOString();
const q = { ticket: "T-15", key: "t-15" }, project = "acme", app = "web", other = "2026-11-07-a";
const writer = { session: "train", pid: 1, started: iso(now - 90_000) };
const car = { tickets: [q.ticket], branch: "fix", head: SHA_A, coordinator: "coord", departs: "next", accept: "/a" };
const board: Board = { v: 1, project, app, code: CODE, writer, updated: iso(now - 1000), round: 1, cars: [car], steps: [
	{ id: 1, kind: "assemble", name: "assemble", round: 1, status: "completed", outcome: "passed" },
	{ id: 2, kind: "review", name: "assembly-review", round: 1, status: "in_progress" },
	{ id: 3, kind: "land", name: "land", round: 1, status: "completed", outcome: "failed" },
] };
const by = { role: "main" as const, session: "integ", name: "integrator" };
const received = (train = CODE, at = now - 4000): StateEntry => ({ state: "received", at: iso(at), train, by, departs: "next" });
const returned: StateEntry = { state: "returned", at: iso(now - 2000), by, reason: "check first" };
function life(states: StateEntry[] = [received(), returned], over: Partial<CarFile> = {}) {
	const file: CarFile = { v: 1, project, app, car, coordinator: "coord", states, ...over };
	return { project: file.project, file, riding: true };
}
const forward = (at: number, head = SHA_A, name = app): ForwardRecord => ({ fwd: "0".repeat(16), from: "coord", to: ["integ"], at, slips: [{ app: name, head, tickets: ["t-15"], branch: "fix" }] });
const book = (forwards: ForwardRecord[] = [], lives = [life()]): ReturnType<CarBook["ownerRead"]> => ({ forwards, lives, unconfirmed: [] });
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "sb-owner-resend-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
function publish(over: Partial<Board> = {}, end?: BoardEnd) {
	const b = { ...board, ...over }, dir = join(root, "trainboard", b.project, b.code);
	assert.deepEqual(validateBoard(b), []);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "board.json"), JSON.stringify(b));
	if (end) writeFileSync(join(dir, "end.json"), JSON.stringify(end));
	return dir;
}
function yard(status: YardTrain["status"] = "opened") {
	const dir = join(root, "trainboard", project), y = { v: 1, project, updated: iso(now), writer: { ...writer, session: "integ" }, trains: [{ code: CODE, app, status, cars: [car], ...(status === "opened" ? { session: "train" } : {}) }] };
	assert.deepEqual(validateYard(y), []);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "yard.json"), JSON.stringify(y));
}
const ask = (over: Partial<OwnerDeps> = {}) => lookupOwners(q, { stateDir: root, now, live: new Map(), cars: book(), ...over });
const pending = (a: OwnerAnswer) => a.owners.filter(o => o.relation === "forwarded").map(o => [o.app, o.head, o.since]);
function noHint(a: OwnerAnswer) {
	assert.ok(!("resend" in a), a.resend);
	assert.doesNotMatch(ownerLines(a).join("\n"), /resend:/);
}
function unknown(a: OwnerAnswer, head = SHA_A) {
	const advice = a.resend ?? "";
	assert.match(advice, /unknown.*(?:train|integrator) host.*owner T-15/i);
	const text = ownerLines(a).join("\n");
	assert.ok(text.includes(advice));
	if (head) assert.ok(advice.includes(`${app}@${head}`), advice);
}

test("#38: a failed land ends the train without end.json; opening its session was not a wait or a drop", async () => {
	const dir = publish();
	yard();
	const file = join(dir, "board.json"), before = readFileSync(file), cars = book(), snapshot = structuredClone(cars);
	const a = await ask({ cars });
	assert.deepEqual(a.partial, undefined);
	assert.deepEqual(a.owners.map(o => [o.kind, o.relation, o.state]).sort(), [["car", "returned", "returned"], ["integrator", "done", "opened"], ["train", "done", "ended"]]);
	assert.equal(a.owners.find(o => o.kind === "train")?.evidence[0]?.ended, "none");
	assert.doesNotMatch(ownerLines(a).join("\n"), /\b(riding|waiting|forwarded)\b/);
	unknown(a);
	assert.deepEqual(cars, snapshot);
	assert.deepEqual(readFileSync(file), before);
});
for (const head of [SHA_A, SHA_B]) test(`#38: a later forward of ${head[0]} survives the return of A in JSON and text`, async () => {
	publish();
	yard();
	const cars = book([forward(now - 5000), forward(now - 2000), forward(now - 100, head)]);
	const a = await ask({ cars });
	assert.deepEqual(pending(a), [[app, head, iso(now - 100)]]);
	assert.equal(a.owners.find(o => o.relation === "returned")?.head, SHA_A);
	assert.equal(a.owners[0]?.relation, "forwarded");
	const lines = ownerLines(a);
	assert.ok(lines.some(s => s.includes("forwarded") && s.includes(`${app}@${head}`) && s.includes("awaiting receipt")));
	assert.ok(lines.some(s => s.includes("returned") && s.includes(`${app}@${SHA_A}`)));
	if (head === SHA_A) noHint(a);
	else unknown(a);
});

test("compare every matching life, not array order, a different app or a different ticket; never resurrect expired forwards", async () => {
	const next = life([received(other, now - 500)]), resend = forward(now - 1000);
	for (const lives of [[life(), next], [next, life()]]) {
		assert.deepEqual(pending(await ask({ cars: book([resend, forward(now)], lives) })), [], "a receipt still in force took the car");
	}
	const otherTicket = life([received()], { car: { ...car, tickets: ["T-151"] } });
	const a = await ask({ cars: book([resend, forward(now, SHA_A, "api"), forward(now - FORWARD_KEEP_MS, SHA_B)], [life(), otherTicket]) });
	assert.deepEqual(pending(a), [[app, SHA_A, iso(resend.at)], ["api", SHA_A, iso(now)]]);
	assert.deepEqual(pending(await ask({ cars: book([forward(now - 2000), forward(now - 2500)]) })), []);
	const near = `${SHA_A.slice(0, 39)}b`;
	assert.deepEqual(pending(await ask({ cars: book([forward(now - 3000, near)]) })), [[app, near, iso(now - 3000)]]);
});

test("effective end overrides the step, a newer board overrides the file, and void does not end a ride", async () => {
	const landed: BoardEnd = { v: 1, at: iso(now - 1000), by: "integ", outcome: "landed", commit: SHA_B, reason: "merged", evidence: "/e" };
	publish({}, landed);
	const train = async () => (await ask({ cars: book([], []) })).owners.find(o => o.kind === "train")!;
	assert.equal((await train()).relation, "landed");
	publish({ updated: iso(now), steps: [{ ...board.steps[2]!, outcome: "void" }] });
	assert.equal((await train()).relation, "riding");
	publish({ updated: iso(now), steps: [{ ...board.steps[2]!, outcome: "passed" }] });
	assert.equal((await train()).relation, "landed");
	publish({ updated: iso(now), steps: [] }, { v: 1, at: iso(now), by: "integ", outcome: "none", reason: "stopped", evidence: "/e" });
	assert.equal((await train()).relation, "done");
});

test("an opened or refused yard row is history even without a board; only a forming or departing train waits", async () => {
	for (const [status, relation] of [["forming", "waiting"], ["departing", "waiting"], ["opened", "done"], ["refused", "done"]] as const) {
		yard(status);
		const a = await ask({ cars: book([], []) });
		assert.deepEqual(a.owners.map(o => [o.state, o.relation]), [[status, relation]]);
		if (status === "opened") unknown(a);
		if (relation === "waiting") noHint(a);
	}
});

test("an old receipt cannot keep an ended ride active; match project, app, head and train, not just SHA", async () => {
	publish();
	yard("forming");
	publish({ code: other, steps: [] });
	const live = life([received(other, now - 500)]);
	const a = await ask({ cars: book([forward(now - 1000)], [live, life()]) });
	assert.deepEqual(a.owners.filter(o => o.relation === "riding" || o.relation === "waiting").map(o => [o.kind, o.train]), [["train", other], ["car", other]]);
	for (const [over, active] of [[{}, false], [{ app: "api" }, true], [{ project: "other" }, true], [{ car: { ...car, head: SHA_B } }, true]] as const) {
		const result = await ask({ cars: book([], [life([received()], over)]) });
		assert.equal(result.owners.some(o => o.kind === "car" && o.relation === "riding"), active);
		assert.doesNotMatch(JSON.stringify(result), /"project":/);
	}
});

test("a returned or removed car no longer rides even if the rest of the train still does", async () => {
	publish({ steps: [] });
	assert.ok(!(await ask()).owners.some(o => o.relation === "riding"));
	publish({ steps: [], removed: [{ head: SHA_A, ticket: q.ticket, why: "excluded" }] });
	const a = await ask({ cars: book([], [life([received()])]) });
	assert.ok(!a.owners.some(o => o.relation === "riding" || o.relation === "waiting"));
	assert.ok(a.owners.some(o => o.relation === "dropped"));
});

test("a complete empty book or ordinary todo has no resend question", async () => {
	const cars = book([], []);
	noHint(await ask({ cars }));
	noHint(await ask({ cars, sources: { capacity: async () => [{ kind: "main", relation: "doing", session: "coord", match: "ticket", evidence: [{ source: "todo" }] }] } }));
});

test("a capacity cut alone does not put a current receipt in doubt", async () => {
	const dir = join(root, "capacity");
	mkdirSync(dir);
	for (let i = 0; i < 65; ++i) writeFileSync(join(dir, `main-${i}.json`), "{}");
	const a = await ask({ cars: book([], [life([received()])]) });
	assert.deepEqual(a.partial, ["capacity"]);
	noHint(a);
});

test("a confirmed landing or a current or landed board settles the ride", async () => {
	noHint(await ask({ cars: book([], [life([received(), { state: "landed", at: iso(now), by, version: "1.0.0", commit: SHA_B }])]) }));
	yard();
	publish({ steps: [] });
	noHint(await ask({ cars: book([], []) }));
	publish({ steps: [{ ...board.steps[2]!, outcome: "passed" }] });
	noHint(await ask({ cars: book([], []) }));
});

test("a drop without a later forward suggests checking another host only if applicable", async () => {
	const a = await ask({ cars: book([], [life([received(), { ...returned, state: "dropped" }])]) });
	unknown(a);
	assert.match(a.resend!, /if .*host/i);
});

test("unknown on a cut, bad evidence, missing book or restart; unconfirmed history cannot swallow a real forward", async () => {
	const dir = publish();
	unknown(await ask({ cars: undefined }));
	const history = { ...life([received()]), key: "web-a" };
	const a = await ask({ cars: { ...book([forward(now)], []), unconfirmed: [history] } });
	assert.deepEqual(pending(a), [[app, SHA_A, iso(now)]]);
	assert.equal(a.owners.find(o => o.state === "unconfirmed (restart)")?.relation, "unknown");
	unknown(a);
	writeFileSync(join(dir, "end.json"), "{");
	const bad = await ask();
	assert.deepEqual(bad.partial, ["trainboard"]);
	unknown(bad);
	for (let i = 0; i < 64; ++i) publish({ code: `2026-12-${String(1 + Math.floor(i / 4)).padStart(2, "0")}-${"abcd"[i % 4]}`, cars: [] });
	const cut = await ask({ cars: book([forward(now)]) });
	assert.deepEqual(cut.partial, ["trainboard"]);
	unknown(cut);
});

test("stale and historical sightings cannot advertise a live car to a peer; a live train still can, with no details", async () => {
	const facts = ["coord", "integ", "train"].map(session => ({ session, name: "holder", state: "working", workers: [], workspace: "space" }));
	const scope = new Map(facts.map(f => [f.session, { name: f.name, cwd: root }]));
	const peer = (cars = book(), sessions = facts) => answerForPeer({ stateDir: root, now: () => now, book: () => ({ ownerRead: () => cars }), look: () => ({ at: now, facts: sessions, scope }) }, q.ticket, root);
	publish();
	yard();
	assert.deepEqual(await peer(), { hit: false });
	publish({ updated: iso(now - STALE_MS), steps: [] });
	assert.equal((await peer(book([], []), facts.slice(0, 2)))?.hit, false);
	assert.deepEqual(await peer(book([], [])), { hit: true, relation: "car", name: "holder" });
});
