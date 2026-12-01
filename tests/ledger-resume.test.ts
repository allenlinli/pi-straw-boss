import assert from "node:assert/strict";
import { test } from "node:test";
import { handoverSnapshot } from "../src/handovertodo.ts";
import { resumeCall } from "../src/straggler.ts";

// What the rescue's todo binding rests on (docs/specs/2026-12-01-straggler-rescue.md §5, "The todo binding across launchers"). pi-todo-ledger is not a dependency of sb, so its rules are
// modelled here, as tests/park.test.ts does, from its 0.13.0 source: `src/ledger/herdr-owner.ts` (a `subagent_resume` binds its new run to the one task of the calling session's own branch whose
// `metadata.herdr.runs[]` names the `sessionPath`, as `session` or `also`), `src/ledger/import-snapshot.ts` (an import into an empty list keeps every task field and sets `origin.session`)
// and `move.ts` (a move runs in the source's own pi). The live checks run the real ledger.

type Task = { id: number; uid: string; subject: string; status: string; owner?: string; metadata: { boundBranch?: unknown; herdr: { name: string; id: string; runs: { name: string; id: string; session: string; also?: string[] }[] } }; origin?: { session: string } };
type List = { tasks: Task[]; nextId: number };

/** herdr-owner.ts: the resume's run joins the one task of `list` that names the session; none or two bind nothing. */
function ledgerResume(list: List, d: { id: string; name: string; sessionPath: string }): List {
	const hits = list.tasks.filter((t) => t.status !== "deleted" && t.metadata.herdr.runs.some((r) => r.session === d.sessionPath || r.also?.includes(d.sessionPath)));
	if (hits.length !== 1) return list;
	const t = hits[0]!;
	return { ...list, tasks: list.tasks.map((x) => (x === t ? { ...t, owner: d.name, metadata: { ...t.metadata, herdr: { ...t.metadata.herdr, id: d.id, runs: [...t.metadata.herdr.runs, { name: d.name, id: d.id, session: d.sessionPath }] } } } : x)) };
}
/** import-snapshot.ts: only into an empty list; every task field kept, `origin.session` set. */
function ledgerImport(into: List, snapshot: List, from: string): List {
	if (into.tasks.length) throw new Error("import needs an empty list");
	return { tasks: snapshot.tasks.map((t) => ({ ...structuredClone(t), origin: { session: from } })), nextId: snapshot.nextId };
}

const SESSION = "/s/2026-12-01T00-01-00-000Z_0accb6d1-aaaaaaaa-bbbbbbbb-cccc.jsonl";
const bound = { repo: "/repo/.git", ref: "feat/parser", worktree: "/wt/feat-parser", start: "5f0c2a9e41b7d3c8a6e2f1b0c9d8e7f6a5b4c3d2" };
const first = (): List => ({ nextId: 4, tasks: [
	{ id: 3, uid: "t_ABCDEFGHIJ", subject: "port the parser", status: "in_progress", owner: "api-worker", metadata: { boundBranch: bound, herdr: { name: "api-worker", id: "0accb6d1", runs: [{ name: "api-worker", id: "0accb6d1", session: SESSION }] } } },
	{ id: 2, uid: "t_KLMNOPQRST", subject: "other", status: "pending", metadata: { herdr: { name: "x", id: "r2", runs: [{ name: "x", id: "r2", session: "/s/other.jsonl" }] } } },
] });
const call = JSON.parse(resumeCall({ session: SESSION, name: "api-worker", item: "t_ABCDEFGHIJ" }, "m")) as { sessionPath: string; name: string; item: string };

test("a handover snapshot keeps metadata.herdr.runs[].session, so a resume by sessionPath in the successor binds to the same todo uid", () => {
	const { data } = handoverSnapshot(first());
	assert.ok(data);
	const after = ledgerResume(data as unknown as List, { id: "n1", name: call.name, sessionPath: call.sessionPath });
	const t = after.tasks.find((x) => x.uid === call.item)!;
	assert.deepEqual(t.metadata.herdr.runs.map((r) => r.id), ["0accb6d1", "n1"]);
	assert.equal(t.owner, "api-worker");
	assert.deepEqual(t.metadata.boundBranch, bound);
});

test("a resume from a second session with an empty list binds nothing; after the import of the first session's todos it binds to the same uid, owner and branch binding kept", () => {
	const empty: List = { tasks: [], nextId: 1 };
	assert.deepEqual(ledgerResume(empty, { id: "n2", name: call.name, sessionPath: call.sessionPath }), empty, "an adopter without the import binds no todo");
	const imported = ledgerImport(empty, first(), "/s/closed-main.jsonl");
	const after = ledgerResume(imported, { id: "n2", name: call.name, sessionPath: call.sessionPath });
	const t = after.tasks.find((x) => x.uid === call.item)!;
	assert.deepEqual(t.metadata.herdr.runs.map((r) => r.id), ["0accb6d1", "n2"]);
	assert.equal(t.owner, "api-worker");
	assert.deepEqual(t.metadata.boundBranch, bound);
	assert.deepEqual(t.origin, { session: "/s/closed-main.jsonl" });
	assert.throws(() => ledgerImport(after, first(), "/s/x.jsonl"), /empty list/, "an import after another todo call is refused");
});
