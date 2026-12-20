import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Unit } from "../src/net.ts";
import { El } from "./fake-dom.ts";

// Observe Node's real runtime edges, including re-exports but not erased types or lazy chunks.
const gui = new URL("../gui/", import.meta.url).href, edges = new Map<string, Set<string>>();
const hook = registerHooks({ resolve(specifier, context, next) {
	const result = next(specifier, context), parent = context.parentURL;
	if (parent?.startsWith(gui) && result.url.startsWith(gui) && result.url.endsWith(".ts")) {
		const from = parent.slice(gui.length), imports = edges.get(from) ?? new Set<string>();
		edges.set(from, imports.add(result.url.slice(gui.length)));
	}
	return result;
} });
const { doing, LABEL, liveMark, liveNote, roleName, roleWord, say, urgent, waitTitle } = await import("../gui/render.ts");
const { activityOf } = await import("../gui/sessionfacts.ts");
const { alertsOf } = await import("../gui/alerts.ts");
await import("../gui/log.ts");
hook.deregister();
const { getLocale, overwriteGetLocale } = await import("../gui/paraglide/runtime.js");
const { usePack } = await import("../gui/nouns.ts");

function forbidden(entry: string, targets: string[]): string[] {
	const seen = new Set<string>(), hits: string[] = [];
	function visit(file: string, path: string[]) {
		if (seen.has(file)) return;
		seen.add(file);
		for (const next of edges.get(file) ?? []) {
			if (targets.includes(next)) hits.push([...path, next].join(" → "));
			else visit(next, [...path, next]);
		}
	}
	visit(entry, [entry]);
	return hits;
}

test("the map does not import itself through the head band and head page", () => {
	assert.ok(edges.has("render.ts") && edges.has("headpage.ts"), "observed the runtime graph");
	assert.deepEqual(forbidden("render.ts", ["render.ts"]), []);
});

test("activity rules have no locale dependency; unit words, session facts, alerts and log load no renderer", () => {
	const models = ["sessionfacts.ts", "log.ts", "alerts.ts", "unitwords.ts", "unitstate.ts"];
	assert.deepEqual(models.flatMap(file => forbidden(file, ["render.ts", "dom.ts", "composer.ts"])), []);
	assert.deepEqual(forbidden("unitstate.ts", ["sentences.ts", "nouns.ts", "unitwords.ts"]), []);
	for (const file of models) assert.ok(edges.has(file), `observed ${file}`);
});

const net = (unit: Unit) => ({ bases: [{ id: "w", label: "Workspace", mark: unit.mark, tower: null, tabs: [], outposts: [], outside: [unit] }] });
const child: Unit = { id: "u", key: "u", role: "subagent", name: "Scout", control: true, ended: true, mark: "commanding", note: "tool:read:a", subs: [] };

test("a finished interactive child closes its alert, not its channel; only closed busy marks stop spinning", () => {
	assert.equal(alertsOf(net(child), 1).get("u")?.closed, true);
	assert.equal(liveMark(child, undefined, "commanding"), "commanding");
	assert.equal(liveNote(child, undefined, "commanding"), doing(child.note, "commanding"));
	for (const mark of ["working", "commanding", "waiting", "error", "idle", "done", "unknown"] as const) {
		const busy = mark === "working" || mark === "commanding", asks = mark === "waiting" || mark === "error";
		assert.equal(urgent(mark), asks);
		assert.equal(liveNote(child, "live", mark), busy ? doing(child.note, mark) : asks ? LABEL[mark]() : "");
		for (const [unit, state] of [[{ ...child, control: false }, "live"], [child, "recent"], [undefined, undefined]] as const) {
			assert.equal(liveMark(unit, state, mark), busy ? "done" : mark);
			assert.equal(liveNote(unit, state, mark), "");
			assert.equal(activityOf(unit, state, mark), undefined);
		}
	}
	assert.deepEqual(activityOf(child, "live", "waiting"), { mark: "waiting", text: LABEL.waiting(), kind: "tool" });
});

test("activity details retain the entire tool or monitor name, fixed words and unknown notes", t => {
	const original = getLocale;
	t.after(() => overwriteGetLocale(original));
	overwriteGetLocale(() => "en");
	const monitors = (["stale", "error"] as const).map(status => ({ id: status, what: "a:b:c", status, lines: 0, at: 2 }));
	const notices = [...alertsOf(net({ ...child, monitors }), 1).values()].filter(a => a.unit);
	assert.deepEqual(notices.map(a => [a.mark, a.note, doing(a.note, a.mark)]), [
		["error", "monitor:stale:a:b:c", "Monitor went quiet and stopped: a:b:c"],
		["error", "monitor:error:a:b:c", "Monitor failed: a:b:c"],
	]);
	for (const [note, expected] of [[undefined, "commanding"], ["", "commanding"], ["tool:read:a", "using read:a"], ["monitor:other:x:y", "Monitor failed: x:y"], ["phase:2", "phase:2"], ["constructor", "constructor"], ["watching a monitor ", "watching a monitor "]] as const) assert.equal(doing(note, "commanding"), expected);
	assert.deepEqual(activityOf({ note: "watching a monitor" }, "live", "commanding"), { text: "Watching a monitor", mark: "commanding", kind: "monitoring" });
	assert.equal(activityOf({ note: "monitor:error:test" }, "live", "working")?.kind, "thinking");
});

test("the monitoring attribute follows the exact note and clears when the view replaces its text", () => {
	const root = new El("div"), line = new El("span"), watching = "watching a monitor";
	line.className = "note";
	root.append(line);
	for (const [note, value, flagged] of [[watching, undefined, true], [watching, "yard", false], [watching, doing(watching, "working"), true], ["tool:read", doing(watching, "working"), false], ["monitor:error:x", undefined, false]] as const) {
		say(root as unknown as Element, ".note", note, "working", value);
		assert.equal(line.textContent, value ?? doing(note, "working"));
		assert.equal(line.hasAttribute("data-monitoring"), flagged);
	}
});

test("mark, role, graph and note words follow locale and theme changes after import", t => {
	const original = getLocale;
	t.after(() => { overwriteGetLocale(original); usePack(undefined); });
	overwriteGetLocale(() => "en");
	assert.deepEqual([LABEL.working(), roleWord("main", "coordinator", "fan-out/fan-in"), waitTitle("member", "A")], ["working", "coordinator · fan-out", "chatter · A"]);
	overwriteGetLocale(() => "zh-TW");
	assert.deepEqual([LABEL.working(), roleWord("main", "coordinator", "fan-out/fan-in"), waitTitle("member", "A")], ["工作中", "協調者 · 分支匯流", "聊天者 · A"]);
	assert.deepEqual(["thinking", "watching a monitor", "idle", "waiting on a question", "finished", "tool:edit"].map(note => doing(note, "working")), ["思考中", "監看中", "閒置", "等待回答", "已完成", "使用 edit"]);
	usePack({ "zh-TW": { role_main: "領隊" } });
	assert.equal(roleWord("main", "constructor", "unknown"), "領隊");
	assert.equal(roleWord("member", undefined, "fan-out/fan-in"), "聊天者");
	assert.equal(roleName("__proto__"), "__proto__");
	assert.equal(roleWord("custom", "unknown"), "custom");
});
