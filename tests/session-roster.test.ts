import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { collect } from "../src/dashboard.ts";
import type { Pane, Session, Workspace } from "../src/herdr.ts";
import { buildNet, type Ref } from "../src/net.ts";

const workspaces: Workspace[] = [{ workspace_id: "w", label: "work" }, { workspace_id: "x", label: "other" }];
const pane = (id: string, role: string, workspace_id = "w"): Pane => ({ pane_id: id, tab_id: "pane-tab", workspace_id, agent: "pi", tokens: { sb_role: role } });
const session = (id: string, tab?: string, label = tab, workspace = "w", paneId = id): Session => ({
	id, herdrLocation: { status: "unknown", paneId, workspace: { id: workspace, label: workspace }, tab: tab === undefined ? undefined : { id: tab, label: label! } },
});
const dashboard = (sessions: Session[], panes: Pane[]) => collect({ workspaceId: "w", sessions: async () => sessions,
	run: async () => assert.fail("unexpected command"), world: async () => ({ panes, workspaces, tabs: [] }) });

test("tabs follow object key order, keep their first label and move only mains ahead, stably, in both views", async () => {
	const sessions = [session("a", "z", "first"), session("b", "10"), session("c", "z"), session("d", "2"), session("e", "z"),
		session("f", "__proto__"), session("g", "z"), session("a", "z", "again"), session("other", "z", "elsewhere", "x")];
	const panes = [pane("a", "member", "x"), pane("a", "main"), pane("b", "train"), { ...pane("c", "main"), agent: "shell" },
		pane("d", "member"), pane("e", "train"), pane("f", "member"), pane("g", "main"), pane("other", "main", "x")];
	const [base, other] = buildNet({ sessions, panes, workspaces, children: () => [] }).bases;
	assert.deepEqual(base!.tabs.map(t => [t.id, t.label, t.units.map(u => [u.id, u.role, u.control])]), [
		["2", "2", [["d", "member", true]]], ["10", "10", [["b", "train", true]]],
		["z", "first", [["c", "main", false], ["g", "main", true], ["a", "member", true], ["e", "train", true], ["a", "member", true]]],
		["__proto__", "__proto__", [["f", "member", true]]],
	]);
	assert.deepEqual(other!.tabs.map(t => [t.label, t.units.map(u => u.id)]), [["elsewhere", ["other"]]]);
	assert.deepEqual((await dashboard(sessions, panes)).rows.map(r => [r.text, r.kind]), [
		["tab 2", undefined], ["d", "member"], ["tab 10", undefined], ["b", "train"], ["tab first", undefined],
		["c", "main"], ["g", "main"], ["a", "member"], ["e", "train"], ["a", "member"], ["tab __proto__", undefined], ["f", "member"],
	]);
});

test("a joined session without a tab still holds its pane and children; only the local dashboard requires the tab", async () => {
	const sessions = [session("missing"), session("local", "t"), session("away", undefined, undefined, "x"),
		{ id: "unplaced", herdrLocation: { status: "unknown", paneId: "unplaced" } }, session("stray", "t"), session("absent", "t")];
	const panes = [pane("missing", "main"), pane("local", "member"), pane("away", "train"), pane("unplaced", "member"),
		pane("stray", "Main"), pane("child", "worker")];
	const seen: string[] = [];
	const { bases } = buildNet({ sessions, panes, workspaces, children(p) {
		seen.push(p!.pane_id);
		return p!.pane_id === "missing" ? [{ group: "net", depth: 2, mark: "working", text: "kid", pane: "child" }] : [];
	} });
	assert.deepEqual(seen, ["missing", "local", "away", "unplaced", "stray"]);
	assert.deepEqual(bases.map(b => [b.id, b.tabs.flatMap(t => t.units.map(u => u.id)), b.outside.map(u => u.id)]), [["w", ["local"], ["stray"]]]);
	assert.deepEqual((await dashboard(sessions.slice(1), panes)).rows.map(r => r.text), ["tab t", "local"]);
	await assert.rejects(dashboard(sessions, panes), TypeError);
});

test("the net visits joined launchers before towers and outside panes; duplicate ids keep the last children and the tower ref", () => {
	const sessions = [session("same", "t", "t", "w", "first"), session("main", "t"), session("same", "t", "t", "w", "last"),
		session("outside", "t"), session("later", "t", "t", "w", "outside"), session("kid", "t")];
	const panes = [pane("first", "member"), pane("main", "main"), pane("last", "train"), pane("outside", "tower"), pane("kid", "worker")];
	const refs = new Map<string, Ref>(), seen: string[] = [];
	const [base] = buildNet({ sessions, panes, workspaces: [{ ...workspaces[0]!, tokens: { tower: "same" } }], children(p) {
		seen.push(p!.pane_id);
		return [{ group: "net", depth: 2, mark: "idle", text: `call ${seen.length}`, pane: p!.pane_id === "outside" ? "kid" : undefined }];
	} }, refs).bases;
	assert.deepEqual(seen, ["first", "main", "last", "first", "outside", "kid"]);
	assert.deepEqual(base!.tabs[0]!.units.map(u => [u.role, u.subs[0]!.name]), [["main", "call 2"], ["member", "call 4"], ["train", "call 4"]]);
	assert.deepEqual(base!.outside.map(u => [u.id, u.subs[0]!.name]), [["outside", "call 5"]]);
	assert.deepEqual([base!.tower?.subs[0]?.name, refs.get("same")?.role, refs.get("same")?.pane], ["call 4", "tower", "first"]);
});

test("the read-only roster owns joined roles and main-first grouping, independently of the terminal and views", () => {
	const source = (name: string) => readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
	const readers = [source("net"), source("dashboard")];
	assert.ok(readers.every(text => !/\bsb_role\b|Object\.groupBy\(|Number\(\w+\.role === "main"\)/.test(text.replace(/\/\/.*$/gm, ""))),
		"the snapshot and dashboard still interpret role tokens or group sessions themselves");
	for (const reader of readers) {
		assert.match(reader, /\bsessionRoster\(/);
		assert.match(reader, /\btabsOf\(/);
	}
	const adapter = source("coordination/session-roster"), model = source("coordination/domain/roster");
	assert.match(adapter, /\bjoinedRole\(/);
	assert.doesNotMatch(adapter, /Object\.groupBy\(|=== "(?:main|member|train)"/);
	assert.doesNotMatch(model, /\b(?:import|require|process|globalThis|Date|fetch|Herdr|Session|Pane|Unit|Snapshot|herdrLocation|pane_id|sb_role)\b/);
});
