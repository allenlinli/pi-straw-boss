import assert from "node:assert/strict";
import { test } from "node:test";
import { adoptRefusal, mainName, closedForGood, closedText, type CloseoutRecord, CUT_OFF_MS, due, reopenRefusal, stopFor } from "../src/closeoutrule.ts";
import type { StragglerState } from "../src/straggler.ts";

// A main closed for good (docs/specs/2026-12-01-straggler-rescue.md §5): who is, the stop each run gets, the tower's notice, and the admissions of a reopen and an adopt.

test("closed for good: a main with no handover, no successor and an open run; nobody else", () => {
	const main = { role: "main" as const, handedOver: false, successor: false, openRuns: 1 };
	assert.equal(closedForGood(main), true);
	for (const role of ["member", "train", "tower"] as const) assert.equal(closedForGood({ ...main, role }), false, role);
	assert.equal(closedForGood({ ...main, handedOver: true }), false);
	assert.equal(closedForGood({ ...main, successor: true }), false);
	assert.equal(closedForGood({ ...main, openRuns: 0 }), false);
});

test("the stop per state: cancel for tracked, a pane close for the run's own pane, nothing for a foreign pane, a straggler or a parked run", () => {
	assert.equal(stopFor("tracked", false), "cancel");
	assert.equal(stopFor("running", true), "close-pane");
	assert.equal(stopFor("running", false), "none", "running by its activity alone: no pane of its own");
	assert.equal(stopFor("idle-own", true), "close-pane");
	assert.equal(stopFor("restored", false), "close-pane");
	for (const s of ["foreign", "straggler", "parked", "confirming", "looping"] as StragglerState[]) assert.equal(stopFor(s, false), "none", s);
	for (const own of [true, false]) assert.equal(stopFor("foreign", own), "none", "a foreign pane is never stopped, whoever asks");
});

const NOW = Date.parse("2026-12-01T14:05:00Z");
const record = (o: Partial<CloseoutRecord> = {}): CloseoutRecord => ({
	v: 1, at: NOW - 3 * 60_000, step: "closed", role: { role: "main" }, lineage: ["/s/m.jsonl"],
	main: { session: "01a2b3c4-0000-4000-8000-000000000001", file: "/s/m.jsonl", name: "api work", kind: "worker", workspace: "w1" },
	runs: [
		{ id: "0accb6d1", name: "api-worker", agent: "worker", item: "t_ABCDEFGHIJ", subject: "port the parser", session: "/s/x_0accb6d1.jsonl", worktree: "/wt/feat-parser", branch: "feat/parser", state: "tracked", outcome: "cancelled" },
		{ id: "5f0c2a9e", name: "doc-fix", agent: "worker", session: "/s/x_5f0c2a9e.jsonl", state: "foreign", pane: "w2:p3", outcome: "left running in pane w2:p3, which someone started by hand; it is offered once that pi ends" },
	], ...o,
});

test("the tower's notice lists each run with its role, todo, session, worktree, branch and outcome, and gives both calls as valid JSON", () => {
	const text = closedText(record());
	assert.match(text, /^main_closed: main «api work» \(session 01a2b3c4, kind worker\) was closed at 2026-12-01T14:02Z with no successor/);
	assert.match(text, /- api-worker: role worker, todo t_ABCDEFGHIJ «port the parser», session \/s\/x_0accb6d1\.jsonl, worktree \/wt\/feat-parser \(branch feat\/parser\); cancelled\./);
	assert.match(text, /- doc-fix: role worker, no todo, session \/s\/x_5f0c2a9e\.jsonl; left running in pane w2:p3, which someone started by hand/);
	const calls = text.split("\n").flatMap((l) => (/^- (Reopen|Open)/.test(l) ? [JSON.parse(/ (\{.*\})\. /.exec(l)![1]!)] : []));
	assert.deepEqual(calls[0], { action: "revive", session: "01a2b3c4-0000-4000-8000-000000000001", reason: "<why>" });
	assert.deepEqual(calls[1], { adopt: "01a2b3c4-0000-4000-8000-000000000001", sender: "01a2b3c4-0000-4000-8000-000000000001", request: "<this notice, verbatim>" });
	assert.match(closedText(record({ step: "closing" })), /cut off before it finished: the stops below are not confirmed/);
});

test("when the sweep tells: closed now, a cut-off record after 2 minutes, never a told, taken, expired or day-old one", () => {
	assert.equal(due(record(), NOW), "tell");
	assert.equal(due(record({ step: "closing", at: NOW - 60_000 }), NOW), "wait");
	assert.equal(due(record({ step: "closing", at: NOW - CUT_OFF_MS - 1 }), NOW), "tell");
	assert.equal(due(record({ told: NOW }), NOW), "done");
	assert.equal(due(record({ taken: { how: "reopen", by: "x", at: NOW } }), NOW), "done");
	assert.equal(due(record({ expired: NOW }), NOW), "done");
	assert.equal(due(record({ at: NOW - 25 * 3600_000 }), NOW), "expire");
});

test("reopen and adopt are refused when taken, over 24 h, in another workspace, or with a live pane; adopt also for another sender", () => {
	const a = { now: NOW, workspace: "w1", live: false, sender: "01a2b3c4-0000-4000-8000-000000000001" };
	assert.equal(reopenRefusal(record(), a), undefined);
	assert.equal(adoptRefusal(record(), a), undefined);
	for (const f of [reopenRefusal, adoptRefusal]) {
		assert.match(f(record({ taken: { how: "adopt", by: "99999999", at: NOW } }), a)!, /taken already/);
		assert.match(f(record({ at: NOW - 25 * 3600_000 }), a)!, /over 24 h/);
		assert.match(f(record(), { ...a, workspace: "w2" })!, /another workspace/);
		assert.match(f(record(), { ...a, live: true })!, /runs in a pane/);
		assert.match(f(undefined, a)!, /no close-out record/);
	}
	assert.match(adoptRefusal(record(), { ...a, sender: "someone-else" })!, /sender is not the closed main/);
});

test("live-4: each stopped run's line carries its full rescue call, message included; a run left running in a hand pane has none", () => {
	const text = closedText(record());
	const line = text.split("\n").find((l) => l.trim().startsWith("rescue: subagent_resume "))!;
	const call = JSON.parse(line.trim().slice("rescue: subagent_resume ".length));
	assert.deepEqual([call.sessionPath, call.name, call.item], ["/s/x_0accb6d1.jsonl", "api-worker", "t_ABCDEFGHIJ"]);
	assert.match(call.message, /^Straw Boss: your run stopped before it reported/);
	assert.equal(text.split("\n").filter((l) => l.includes("rescue: subagent_resume")).length, 1, "not for the foreign run");
});

test("live-5: a main named only by pi-intercom's subagent-chat id is told by its label", () => {
	assert.equal(mainName(["subagent-chat-01a232a3-b2b4-7728", "", "api work"], "01a232a3"), "api work");
	assert.equal(mainName(["dnd main", "x", "y"], "01a232a3"), "dnd main");
	assert.equal(mainName(["subagent-chat-1", "", ""], "01a232a3-xyz"), "01a232a3");
});
