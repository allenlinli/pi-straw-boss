import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElection } from "../src/election.ts";
import { GRANT_MS, writeGrant } from "../src/rotategrant.ts";

// The tab's election as a rotation meets it (docs/specs/2026-11-30-boss-rotate.md, review rounds 1 and 2): the tab channel's owner decides every claim on one serialized path, and compares the incumbent with the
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
const election = (dir = mkdtempSync(join(tmpdir(), "psb-grant-")), now = () => 1000) => createElection({ cfg: { now }, s: { c: undefined, pinned: undefined, isTrain: false }, me: () => "owner", guiDir: dir, tell() {} } as never);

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

test("R2-F006: `succeeds` counts only with the old main's one-time grant for that tab and predecessor, in time; a forged, reused, wrong-tab or expired one is an ordinary claim", async () => {
	const dir = mkdtempSync(join(tmpdir(), "psb-grant-")), at = 1000;
	// The predecessor is still listed, so an ordinary claim is refused and only a verified one takes the tab.
	const attempt = async (rotation: { succeeds: string; nonce?: string; tab: string }, now = at) => {
		const ch = channel("pred", ["pred", "next"]);
		await election(dir, () => now).claim(ch as never, "next", false, rotation);
		return ch.main();
	};
	assert.equal(await attempt({ succeeds: "pred", tab: "wA:t1" }), "pred", "a forged succeeds: no grant at all");
	let nonce = writeGrant(dir, { from: "pred", tab: "wA:t1", now: at });
	assert.equal(await attempt({ succeeds: "pred", nonce: "guessed", tab: "wA:t1" }), "pred", "a wrong nonce");
	assert.equal(await attempt({ succeeds: "other", nonce, tab: "wA:t1" }), "pred", "another predecessor");
	assert.equal(await attempt({ succeeds: "pred", nonce, tab: "wA:t2" }), "pred", "a wrong tab");
	assert.equal(await attempt({ succeeds: "pred", nonce, tab: "wA:t1" }), "next", "the grant itself");
	assert.equal(await attempt({ succeeds: "pred", nonce, tab: "wA:t1" }), "pred", "a reused nonce");
	nonce = writeGrant(dir, { from: "pred", tab: "wA:t1", now: at });
	assert.equal(await attempt({ succeeds: "pred", nonce, tab: "wA:t1" }, at + GRANT_MS + 1), "pred", "an expired grant");
});
