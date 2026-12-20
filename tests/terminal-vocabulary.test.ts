import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as client from "../src/herdr.ts";
import * as model from "../src/herdrmodel.ts";
import { towerAt } from "../src/link/routing.ts";
import { seatGate } from "../src/server/typegate.ts";
import type { Role } from "../src/state.ts";

const source = (file: string) => readFileSync(new URL(`../src/${file}.ts`, import.meta.url), "utf8");

test("pi-intercom reports can lack a location or carry an unfamiliar status; towerAt still matches by pane id", () => {
	const location: model.Location = { status: "unknown", paneId: "p", workspace: { id: "w", label: "work" }, tab: { id: "t", label: "tab" } };
	const sessions: client.Session[] = [{ id: "missing" }, { id: "partial", herdrLocation: { status: "current" } },
		{ id: "placed", pid: 42, name: "tower", status: "tool:read", cwd: "/session", herdrLocation: location }];
	const view = { sessions, workspaces: [], tabs: [], panes: [{ pane_id: "p", tab_id: "t", workspace_id: "w", cwd: "/pane", tokens: { sb_role: "tower" } }] };
	assert.equal(towerAt(view, "missing"), undefined);
	assert.equal(towerAt(view, "partial"), undefined);
	assert.deepEqual(towerAt(view, "placed"), { cwd: "/pane", workspace: "w" });
});

test("Herdr stand-ins are exact agent names, not live role tokens or seat glyphs", () => {
	assert.deepEqual([client.STANDIN_AGENT, client.STANDIN_HEAD, client.STANDIN_SOURCE], ["tower", "head", "straw-boss"]);
	for (const agent of ["tower", "head"]) assert.ok(model.isStandin({ agent }));
	for (const agent of [undefined, "", "Tower", "head ", "pi", client.TOWER_LABEL, client.HEAD_LABEL]) {
		const pane: client.Pane = { pane_id: "p", tab_id: "t", agent, tokens: { sb_role: "tower", sb_head: "1" } };
		assert.equal(model.isStandin(pane), false);
	}
	assert.equal(client.isStandin, model.isStandin);
	assert.equal(client.headOf, model.headTowerOf);
	assert.equal(client.HerdrError, model.HerdrError);
});

test("seat proof requires the service's exact glyph, never a role mark or a variation selector", () => {
	const pane = { pane_id: "p" }, labels: Record<client.ServiceKind, string> = { tower: "\u{f043b}", head: "\u{f01a5}" };
	assert.deepEqual(model.SEAT_LABEL, labels);
	assert.deepEqual([client.TOWER_LABEL, client.HEAD_LABEL], [labels.tower, labels.head]);
	for (const kind of ["tower", "head"] as const) {
		assert.equal(seatGate({ pane, tab: { label: labels[kind] }, kind }), "ours");
		for (const label of [undefined, kind, labels[kind] + "\ufe0f", ...Object.values(model.MARK), ...Object.values(model.KIND_MARK)]) {
			assert.equal(seatGate({ pane, tab: { label }, kind }), "stranger");
		}
	}
	assert.deepEqual(model.MARK, { main: "\uf005", member: "\uf007", train: "\uf238", integrator: "\uf126" });
	assert.deepEqual([model.ARROW, model.ALLY_MARK], ["[sub]", "[ally]"]);
});

test("the broker contract and coordination vocabulary have no dependency on terminal or presentation types", () => {
	const roles: Record<Role, boolean> = { tower: true, main: true, member: true, train: true };
	assert.ok(!Object.hasOwn(roles, "head"));
	const legacy = source("herdrmodel") + source("herdr") + source("state");
	assert.deepEqual(legacy.match(/\b(?:interface|type)\s+(?:Session|Location|ServiceKind|Role)\s*(?=[={])/g) ?? [], []);
	for (const [file, names] of [["intercom/session", ["Session", "Location"]], ["coordination/roles", ["ServiceKind", "Role"]]] as const) {
		const text = source(file);
		for (const name of names) assert.match(text, new RegExp(`export (?:interface|type) ${name}\\b`));
		assert.doesNotMatch(text, /\bimport\b|\bfrom\s*["']/);
	}
});

test("the Herdr paths re-export the very same seat labels and role marks their consumers use", async () => {
	const legacy = source("herdrmodel") + source("herdr");
	assert.deepEqual(legacy.match(/\bconst\s+(?:SEAT_LABEL|HEAD_LABEL|TOWER_LABEL|MARK|KIND_MARK|ARROW|ALLY_MARK)\b/g) ?? [], []);
	for (const [file, names] of [["terminal/seats", ["SEAT_LABEL", "HEAD_LABEL", "TOWER_LABEL"]], ["terminal/marks", ["MARK", "KIND_MARK", "ARROW", "ALLY_MARK"]]] as const) {
		const owner = await import(new URL(`../src/${file}.ts`, import.meta.url).href);
		for (const name of names) {
			assert.equal(model[name], owner[name], name);
			assert.equal(client[name], owner[name], name);
		}
	}
	assert.match(source("server/typegate"), /from "\.\.\/terminal\/seats\.ts"/);
	assert.match(source("order"), /from "\.\/terminal\/marks\.ts"/);
});
