import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElection } from "../src/election.ts";

// The tab's election as a rotation meets it (docs/specs/2026-11-30-boss-rotate.md, review rounds 1 to 3): the tab channel's owner decides every claim on one serialized path, and compares the incumbent with the
// claim and writes the winner with no await between, after re-reading the owner and the incumbent.

/** A tab channel this test's session owns: its recorded main, the sessions the broker lists, and a hold on `listSessions` the test releases. */
function channel(main: string | undefined, live: string[]) {
	let state: { payload: { main?: string } } = { payload: main ? { main } : {} }, release: () => void = () => {};
	let gate: Promise<void> | undefined;
	const commits: { main?: string }[] = [];
	return {
		snapshot: () => ({ owner: { sessionId: "owner" }, state }),
		commitState: (p: { main?: string }) => void (commits.push(p), (state = { payload: p })),
		listSessions: async () => (await gate, live.map((id) => ({ id }))),
		commits,
		main: () => state.payload.main,
		hold: () => void (gate = new Promise<void>((r) => (release = r))),
		release: () => (release(), (gate = undefined)),
	};
}
const election = (dir = mkdtempSync(join(tmpdir(), "psb-grant-"))) => createElection({ cfg: { now: () => 1000 }, s: { c: undefined, pinned: undefined, isTrain: false }, me: () => "owner", guiDir: dir, tell() {} } as never);

test("R2-F001: a member's claim that lands while a rotation's claim waits is decided after it, against the main it pinned: one write, never two", async () => {
	const ch = channel("pred", ["next", "mem"]), e = election();
	ch.hold();
	const first = e.claim(ch as never, "next", false);
	const second = e.claim(ch as never, "mem", false);
	await new Promise((r) => setTimeout(r, 5));
	ch.release();
	await Promise.all([first, second]);
	assert.deepEqual(ch.commits.map((c) => c.main), ["next"], "the second claim saw the main the first one pinned");
	assert.equal(ch.main(), "next");
});

test("R2-F001: the owner and the incumbent are read after the last await: a main pinned meanwhile holds the tab", async () => {
	const ch = channel(undefined, ["next", "mem"]), e = election();
	ch.hold();
	const claim = e.claim(ch as never, "next", false);
	await new Promise((r) => setTimeout(r, 5));
	ch.commitState({ main: "mem" }); // another write landed while the claim waited on the broker
	ch.release();
	await claim;
	assert.equal(ch.main(), "mem");
	assert.equal(ch.commits.length, 1, "no second write over it");
});

test("R3: no claim replaces a live main, whatever it names: a forged `succeeds` with a planted grant is an ordinary claim", async () => {
	const dir = mkdtempSync(join(tmpdir(), "psb-grant-")), tab = "wA:t1", nonce = "planted-by-a-local-session";
	// What a local session on the same account could write: the round-2 grant for the tab, naming the live main as the predecessor (rotate review round 3, F006).
	const hex = (text: string) => createHash("sha256").update(text).digest("hex");
	mkdirSync(join(dir, "rotations"), { recursive: true });
	writeFileSync(join(dir, "rotations", `${hex(tab).slice(0, 32)}.json`), JSON.stringify({ v: 1, from: "pred", tab, hash: hex(nonce), until: 10_000 }));
	const ch = channel("pred", ["pred", "next"]), claim = election(dir).claim as (...args: unknown[]) => Promise<void>;
	await claim(ch, "next", false, { succeeds: "pred", nonce, tab });
	assert.equal(ch.main(), "pred", "the live main keeps the tab");
	assert.deepEqual(ch.commits, []);
});

test("R3: a main steps down only for itself: `resign` clears the record that names it, and nobody else's", () => {
	const ch = channel("pred", ["pred", "mem"]), e = election() as unknown as { resign(c: unknown, from: string): void };
	e.resign(ch, "mem");
	assert.equal(ch.main(), "pred");
	e.resign(ch, "pred");
	assert.equal(ch.main(), undefined);
});

test("R4-F010: a guard's crown that was in flight when the main stepped down for its rotation is dropped at the compare; an ordinary claim is not", async () => {
	const st = { c: undefined, pinned: undefined, isTrain: false, rotating: false };
	const e = createElection({ cfg: { now: () => 1000 }, s: st, me: () => "owner", guiDir: mkdtempSync(join(tmpdir(), "psb-grant-")), tell() {} } as never);
	const claim = e.claim as (...args: unknown[]) => Promise<void>;
	const ch = channel(undefined, ["owner"]);
	ch.hold();
	const crowning = claim(ch, "owner", false, "guard");
	await new Promise((r) => setTimeout(r, 5));
	st.rotating = true; // boss_rotate's step-down lands while the guard's claim waits on the broker
	ch.release();
	await crowning;
	assert.equal(ch.main(), undefined, "the guard crowned no one");
	await claim(ch, "owner", false);
	assert.equal(ch.main(), "owner", "the rollback's own claim still counts");
});
