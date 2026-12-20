import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Pane } from "../src/herdr.ts";
import { artifacts, commanding, type Mark, sessionMark, subagents, subagentsOfAll } from "../src/netdata.ts";
import { headUnit, serviceMark } from "../src/nethead.ts";
import type { TowerService } from "../src/net.ts";
import { boardPath, pointer, store } from "../src/transfer/board-record.ts";

const pane = (agent_status?: string): Pane => ({ pane_id: "p", tab_id: "t", agent: "pi", agent_status });

test("a question wins over intercom; only a missing or empty status falls back to the terminal", () => {
	for (const [status, observed, mark] of [
		["tool:read", "blocked", "waiting"], ["idle", "blocked", "waiting"],
		["idle", "working", "idle"], ["unrecognized", "idle", "working"],
		[undefined, "working", "working"], ["", "done", "done"], [undefined, "unrecognized", "unknown"],
	] as const) assert.equal(sessionMark({ id: "s", status }, pane(observed)), mark, `${status} / ${observed}`);
	assert.equal(sessionMark({ id: "s" }), "unknown");
});

const marks: Mark[] = ["working", "waiting", "idle", "done", "error", "unknown", "commanding"];
test("only an idle session commands active children or a running monitor", () => {
	for (const mark of marks) {
		assert.equal(commanding(mark, [], true), mark === "idle" ? "commanding" : mark);
		assert.equal(commanding(mark, ["done", "waiting"]), mark === "idle" ? "commanding" : mark);
		assert.equal(commanding("idle", [mark]), ["working", "waiting", "commanding"].includes(mark) ? "commanding" : "idle");
	}
});

function child(t: TestContext, persistent = false) {
	const dir = mkdtempSync(join(tmpdir(), "sb-marks-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "start_main.jsonl"), session = join(dir, "start_kid-a-b-c.jsonl");
	const parent = { ...pane(), agent_session: { value: file } }, pi = { ...pane("working"), pane_id: "kid", agent_session: { value: session } };
	const scripts = join(artifacts(file), "subagent-scripts");
	mkdirSync(scripts, { recursive: true });
	writeFileSync(join(scripts, "work-kid.sh"), `# Surface: kid\nPI_SUBAGENT_ID='kid' PI_SUBAGENT_SESSION='${session}' PI_SUBAGENT_PERSISTENT=${Number(persistent)}`);
	const record = (phase: string) => store(join(artifacts(file), "subagent-activity", "kid.json"), { phase });
	const reading = (...panes: Pane[]) => {
		const [row] = subagents(parent, panes, Date.now());
		assert.ok(row);
		return [row.mark, row.ended, row.finished, row.pane, row.file];
	};
	return { dir, file, session, parent, pi, scripts, record, reading };
}

test("disappearance ends the display, not the record; a done mark alone proves neither", t => {
	const { record, pi, reading, session } = child(t);
	record("active");
	assert.deepEqual(reading(), ["done", true, undefined, undefined, session]);
	assert.deepEqual(reading({ ...pi, agent: "other", agent_session: { value: "unrelated_kid.jsonl" } }), ["done", true, undefined, undefined, session]);
	assert.deepEqual(reading({ ...pi, agent_status: "done" }), ["done", undefined, undefined, "kid", session]);
	assert.deepEqual(reading({ ...pi, agent_status: undefined }), ["unknown", undefined, undefined, "kid", session]);
	record("done");
	assert.deepEqual(reading(pi), ["done", true, true, "kid", session], "winding down, still backed by pi");
	assert.deepEqual(reading({ ...pi, agent_status: "blocked" }), ["waiting", true, true, "kid", session]);
	assert.deepEqual(reading(), ["done", true, true, undefined, session]);
});

test("a persistent specialist can be working again while its last record still says done", t => {
	const { record, pi, reading, session } = child(t, true);
	record("done");
	assert.deepEqual(reading(pi), ["working", undefined, undefined, "kid", session]);
	assert.deepEqual(reading({ ...pi, agent_status: "idle" }), ["idle", true, true, "kid", session]);
});

test("only a transferred wait overrides an idle pi, not a working pi", t => {
	const { record, pi, reading, session, dir, file } = child(t);
	record("waiting");
	const idle = { ...pi, agent_status: "idle" };
	assert.deepEqual(reading(idle), ["idle", undefined, undefined, "kid", session]);
	const root = randomUUID(), from = { id: "main", file }, to = { id: "next", file: join(dir, "start_next.jsonl") };
	store(pointer(to.file), { dir, root });
	store(boardPath(dir, root), { root, owners: [from, to], place: { paneId: "p", tabId: "t", workspaceId: "" }, active: { from, to }, runs: [{ id: "kid", first: 0 }] });
	const next = { ...pane(), agent_session: { value: to.file } };
	assert.equal(subagents(next, [idle], Date.now())[0]?.mark, "waiting");
	assert.equal(subagents(next, [pi], Date.now())[0]?.mark, "working");
});

test("a delegated resume can be working for labels before it has a matching pi session for control", t => {
	const { scripts, session, parent, pi } = child(t);
	const now = Date.now();
	writeFileSync(join(scripts, `work-resume-${now}.sh`), `# Surface: new\nPI_SUBAGENT_ID='again' PI_SUBAGENT_SESSION='${session}'`);
	const live = { ...pi, pane_id: "new", agent_session: undefined, tokens: { piha_delegated_v1: "live" } };
	const all = [parent, live];
	assert.deepEqual(subagentsOfAll(all, now, 8, true)(parent).map(r => [r.id, r.mark]), [["again", "working"]]);
	assert.deepEqual(subagentsOfAll(all, now)(parent), []);
});

test("a tower without a service follows its session; without a run only commanding survives", () => {
	const standing: TowerService = { state: "standing", queued: 0, allyRuns: [], notices: [], parked: [] };
	const running: TowerService = { ...standing, state: "running", run: { id: "run", kind: "local", startedAt: "now" } };
	const conversation = { since: "now", resumed: false, turns: 1, idle: true, idleMs: 1, capAt: 2 };
	for (const mark of marks) {
		assert.equal(serviceMark(undefined, mark), mark);
		assert.equal(serviceMark(standing, mark), mark === "commanding" ? mark : "idle");
		const fallback = mark === "unknown" || mark === "idle";
		assert.equal(serviceMark(running, mark), fallback ? "working" : mark);
		assert.equal(serviceMark({ ...running, conversation }, mark), fallback ? "idle" : mark);
		assert.equal(serviceMark({ ...running, conversation: { ...conversation, closing: true } }, mark), fallback ? "working" : mark);
	}
	const { head } = headUnit({ all: [], sessions: [{ id: "head", status: "thinking" }], ps: [], readable: () => undefined, keep: r => r.key,
		seam: { key: "head", asks: () => [], chapters: () => [], said: () => undefined, line: () => undefined } });
	assert.deepEqual([head.state, head.mark], ["absent", "idle"], "an absent head is idle even with a session");
});

test("activity decisions belong to the dependency-free coordination model, not the readers", async () => {
	const source = (name: string) => readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
	const rows = source("netdata"), head = source("nethead");
	assert.ok(!/["']commanding["']/.test(rows + head), "readers still decide when to show commanding");
	assert.ok(!/agent_status\s*===|\brecordedDone\b/.test(rows), "the reader still decides session or child precedence");
	assert.ok(!/towerMark\s*===|mark:\s*service\s*\?/.test(head), "the projection still overrides the tower mark");
	assert.match(rows, /return sessionActivity\(/);
	assert.match(rows, /\bchildActivity\(/);
	assert.match(head, /\btowerActivity\(/);
	const model = source("coordination/domain/marks");
	assert.doesNotMatch(model, /\bfrom\s*["']|\b(?:import|require|process|globalThis|fetch|Date|Herdr|Pane|TowerService|agent_status|blocked|piha_delegated_v1)\b/);
	const rules = await import("../src/coordination/domain/marks.ts");
	assert.equal(commanding, rules.commanding);
	assert.equal(rules.sessionActivity("waiting", true), "waiting");
	assert.deepEqual(rules.childActivity({ pi: "commanding", persistent: true, transferred: false, recorded: "completion" }), { mark: "commanding", ended: false, finished: false });
	assert.equal(rules.towerActivity("workspace", "unknown", { running: true, conversationIdle: true, closing: true }), "working");
});
