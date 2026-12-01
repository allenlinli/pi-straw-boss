import assert from "node:assert/strict";
import { test } from "node:test";
import { type Pane, type Session, TOWER_LABEL } from "../src/herdr.ts";
import { trainBase } from "./train-base-fixture.ts";
import { closeAll } from "../src/closeall.ts";

const at = (id: string, name: string, paneId: string): Session => ({ id, name, herdrLocation: { status: "ok", paneId, workspace: { id: paneId.split(":")[0]!, label: "" } } as Session["herdrLocation"] });

function world() {
	const dir = "/work";
	const pi = (id: string, tab: string, role: string, status = "idle"): Pane => ({ pane_id: id, tab_id: tab, workspace_id: "wA", agent: "pi", agent_status: status, cwd: dir, tokens: { sb_role: role } });
	const panes: Pane[] = [pi("wA:p2", "wA:t2", "main"), pi("wA:p3", "wA:t2", "member"), { pane_id: "wA:p4", tab_id: "wA:t2", workspace_id: "wA", cwd: dir }, pi("wA:p1", "wA:t1", "tower")];
	const tabs = [{ tab_id: "wA:t2", workspace_id: "wA", label: "work" }, { tab_id: "wA:t1", workspace_id: "wA", label: TOWER_LABEL }];
	const all = [{ workspace_id: "wA", label: "Base A" }] as { workspace_id: string; label: string; worktree?: Record<string, unknown> }[];
	const fg: Record<string, string[]> = { "wA:p4": ["zsh"] };
	const ran: string[][] = [];
	const run = async (args: string[]) => {
		ran.push(args);
		const [group, cmd] = args;
		const ok = (result: unknown) => JSON.stringify({ result });
		if (group === "workspace" && cmd === "list") return ok({ workspaces: all });
		if (group === "tab" && cmd === "list") return ok({ tabs });
		if (group === "pane" && cmd === "list") return ok({ panes: args[3] ? panes.filter((p) => p.workspace_id === args[3]) : panes });
		if (group === "pane" && cmd === "process-info") return ok({ process_info: { foreground_processes: (fg[args[3]!] ?? []).map((name) => ({ name, argv0: name })) } });
		return "{}";
	};
	const live = [at("tower", "tower · A", "wA:p1"), at("m", "main · A", "wA:p2"), at("b", "member · A", "wA:p3")];
	return { dir, panes, tabs, all, fg, ran, run, live };
}

function twoBases() {
	const w = world();
	w.all.push({ workspace_id: "wC", label: "Base C" }, { workspace_id: "wD", label: "Shells only" });
	w.panes.push({ pane_id: "wC:p1", tab_id: "wC:t1", workspace_id: "wC", agent: "pi", agent_status: "idle", agent_session: { value: "/not-yet.jsonl" }, tokens: { sb_role: "member" } }, { pane_id: "wD:p1", tab_id: "wD:t1", workspace_id: "wD", cwd: w.dir });
	w.live.push(at("c", "member · C", "wC:p1"), at("gui", "gui", "wA:p2"));
	const run = w.run;
	w.run = async (args: string[]) => (args[0] === "tab" && args[1] === "list" && args[3] !== "wA" ? JSON.stringify({ result: { tabs: [{ tab_id: `${args[3]}:t1`, workspace_id: args[3] }] } }) : run(args));
	const closed: string[] = [];
	const go = (check: (key: string) => Promise<{ reason?: string } | undefined> = async () => ({}), by?: string, onClose = (_ws: string) => {}) => closeAll({ run: w.run, sleep: async () => {}, sessions: async () => w.live, check }, "gui", async (ws) => (closed.push(ws), onClose(ws), { status: 200, body: {} }), undefined, by);
	return { w, closed, go };
}

test("close all closes only the invoker's own base; the other bases of the net are not checked or touched", async () => {
	const t = twoBases();
	t.w.fg["wA:p4"] = ["zsh", "vite"];
	const asked: string[] = [];
	const r = await t.go(async (key) => (asked.push(key), {}), "c");
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.deepEqual(t.closed, ["wC"]);
	assert.deepEqual(asked, ["c"], "only the sessions of its own base are asked");
});

test("one refusal in the base closes nothing and lists every reason", async () => {
	const t = twoBases();
	t.w.fg["wA:p4"] = ["zsh", "vite"];
	const r = await t.go(async (key) => (key === "b" ? { reason: "a background monitor is running" } : {}), "m");
	assert.equal(r.status, 409);
	const why = String((r.body as { reason: string }).reason);
	assert.match(why, /Base A: pane wA:p4 runs vite/);
	assert.match(why, /member · A: a background monitor is running/);
	assert.doesNotMatch(why, /Base C/);
	assert.deepEqual(t.closed, []);
});

test("a session outside the net, or in a workspace that is not a base, closes nothing", async () => {
	const t = twoBases();
	assert.equal((await t.go(async () => ({}), "nobody")).status, 400);
	t.w.live.push(at("d", "shell user", "wD:p1"));
	assert.equal((await t.go(async () => ({}), "d")).status, 404, "a workspace with only shells is not on the net");
	assert.deepEqual(t.closed, []);
});

test("the base is looked at again just before it closes, and the server's own session is asked again when it sits there", async () => {
	const t = twoBases();
	let asked = 0;
	const r = await t.go(async (key) => (key === "gui" && ++asked >= 1 ? { reason: "a turn is running" } : {}), "m");
	assert.equal(r.status, 409);
	assert.match(String((r.body as { reason: string }).reason), /Base A cannot close now: a turn is running/);
	const u = twoBases();
	let calls = 0;
	const late = await u.go(async () => (++calls === 3 && (u.w.panes.find((p) => p.pane_id === "wA:p2")!.agent_status = "working"), {}), "m");
	assert.equal(late.status, 409);
	assert.match(String((late.body as { reason: string }).reason), /main · A is working/);
	assert.deepEqual([...t.closed, ...u.closed], []);
});

test("the page's Quit names its base: close all closes that base alone, checked first", async () => {
	const t = twoBases();
	const r = await closeAll({ run: t.w.run, sleep: async () => {}, sessions: async () => t.w.live, check: async () => ({}) }, "gui", async (ws) => (t.closed.push(ws), { status: 200, body: {} }), undefined, undefined, "wC");
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.deepEqual(t.closed, ["wC"]);
});

test("close all finds a base that only a train holds, and refuses it for the train", async () => {
	const t = trainBase();
	t.panes.splice(0, 1); // no tower: the base is on the net by its train alone
	const closed: string[] = [];
	const r = await closeAll({ run: t.run, sleep: async () => {}, sessions: async () => t.live.filter((x) => x.id === "train-1"), check: async () => ({}) }, "gui", async (ws) => (closed.push(ws), { status: 200, body: {} }), undefined, undefined, "wA");
	assert.equal(r.status, 409, JSON.stringify(r.body));
	assert.match(JSON.stringify(r.body), /a train runs in this tab/);
	assert.deepEqual(closed, []);
});
