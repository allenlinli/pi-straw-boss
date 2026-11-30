import assert from "node:assert/strict";
import { test } from "node:test";
import { createElection } from "../src/election.ts";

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
const election = () => createElection({ cfg: { now: () => 1000 }, s: { c: undefined, pinned: undefined, isTrain: false }, me: () => "owner", tell() {} } as never);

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
