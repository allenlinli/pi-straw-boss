import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Answer } from "../gui/post.ts";
import type { Pending } from "../src/ask.ts";
import type { Choice } from "../src/owners.ts";
import { El, page } from "./fake-dom.ts";

const gui = new URL("../gui/", import.meta.url), edges = new Map<string, Set<string>>();
const hook = registerHooks({ resolve(name, context, next) {
	const resolved = next(name, context);
	if (context.parentURL?.startsWith(gui.href)) {
		const from = context.parentURL.slice(gui.href.length);
		edges.set(from, (edges.get(from) ?? new Set()).add(name));
	}
	return resolved;
} });
const { mountAnswer, canAnswer } = await import("../gui/answer.ts");
const { said } = await import("../gui/ask.ts");
hook.deregister();

test("dialog rules belong to one pure panel model, not the renderer or the post adapter", () => {
	const source = (file: string) => readFileSync(new URL(file, gui), "utf8");
	const rules = [/\.outcome\b|\boutcome\s*===/, /\b504\b/, /\.hereOnly\b/, /\.next\s*===\s*"pane"/, /"secret_drop"/, /\.callId\s*===/, /`d\\n/, /===\s*"waiting"/];
	const embedded = ["ask.ts", "answer.ts"].flatMap(file => rules.filter(rule => rule.test(source(file))).map(rule => `${file}: ${rule}`));
	assert.deepEqual(embedded, [], "adapters still decide the outcome, eligibility or dialog identity");
	const model = "ask/flow.ts";
	for (const file of ["ask.ts", "answer.ts"]) assert.ok(edges.get(file)?.has(`./${model}`), file);
	assert.deepEqual([...(edges.get(model) ?? [])], [], "no runtime dependencies on transport, view or locale");
	assert.doesNotMatch(source(model), /\b(?:document|window|fetch|setTimeout|clearTimeout|location|navigator)\b/);
	// ask.ts has its own 204-line limit (imports.test.ts). Count its extracted rules against that same allowance.
	const lines = ["ask.ts", model].reduce((n, file) => n + source(file).trimEnd().split("\n").length, 0);
	assert.ok(lines <= 204, `the panel including its model has ${lines} lines`);
});

const dialog = (callId = "a", digest = "one", choices: Choice[] = [{ label: "Yes" }]): Pending => ({
	callId, tool: "dialog", answer: { dialog: "d", digest, select: { title: "Proceed?", choices }, cancel: true },
});
const reply = (status: number, body: Answer["body"]): Answer => ({ status, body, ok: status < 400 });
const settle = () => new Promise(resolve => setImmediate(resolve));
function panel(remote = false, box: boolean | (() => boolean) = false) {
	const root = new El("div"), sent: Record<string, unknown>[] = [], replies: ReturnType<typeof Promise.withResolvers<Answer>>[] = [];
	page.body.replaceChildren(root);
	page.focused = undefined;
	const ask = mountAnswer(root as unknown as HTMLElement, { key: "u", remote, box, show: () => assert.fail("no terminal"), post(action, body) {
		assert.equal(action, "answer");
		sent.push(body);
		const next = Promise.withResolvers<Answer>();
		replies.push(next);
		return next.promise;
	} });
	const button = (text: string) => root.all(el => el.tagName === "button" && el.textContent === text)[0];
	const options = () => root.all(el => el.getAttribute("role") === "radio");
	const status = () => root.all(el => el.getAttribute("role") === "status")[0]!;
	return { ask, sent, replies, button, options, status, root };
}

test("an explicit dialog verdict wins the wording over 504, but 504 always ends new answers", async () => {
	for (const [body, text, retry] of [
		[{ outcome: "accepted" }, "Cancelled.", false],
		[{ outcome: "busy" }, "Another answer is on its way; check the terminal.", false],
		[{ outcome: "stale", by: "local" }, "It was already answered in the terminal.", false],
		[{ outcome: "rejected", reason: "malformed" }, "The session could not read that answer.", false],
		[{ outcome: "denied", reason: "offline" }, "Not confirmed. Check the terminal.", true],
		[{}, "Not confirmed. Check the terminal.", true],
	] as const) {
		const { ask, replies, button, status } = panel(), r = reply(504, body);
		ask.update(dialog(), true);
		assert.ok(ask.cancel());
		replies[0]!.resolve(r);
		await settle();
		assert.deepEqual(said(r, true), ["outcome" in body && body.outcome === "accepted" ? "ok" : "error", text, ...(retry ? [true] : [])]);
		assert.equal(status().textContent, text + (retry ? "Check again" : ""));
		assert.equal(Boolean(button("Check again")), retry);
		assert.equal(ask.cancel(), false);
	}
});

test("a lost post and an unknown reply retry one cancel verbatim; a denial allows a fresh answer", async () => {
	const { ask, sent, replies, button, status } = panel();
	ask.update(dialog(), true);
	assert.ok(ask.cancel());
	replies[0]!.reject(new Error("offline"));
	await settle();
	for (const r of [reply(200, { outcome: "unknown" }), reply(403, { outcome: "denied", reason: "local_only" })]) {
		assert.equal(ask.cancel(), false);
		button("Check again")!.click();
		assert.equal(sent.at(-1), sent[0]);
		replies.at(-1)!.resolve(r);
		await settle();
	}
	assert.deepEqual({ ...sent[0], answerId: typeof sent[0]!.answerId }, { dialog: "d", digest: "one", cancel: true, answerId: "string" });
	assert.equal(status().textContent, "local_only");
	assert.ok(ask.cancel());
	assert.notEqual(sent[3]!.answerId, sent[0]!.answerId);
	replies[3]!.resolve(reply(200, { outcome: "rejected", reason: "constructor" }));
	await settle();
	assert.equal(status().textContent, "The session refused that answer.");
	assert.deepEqual(said(reply(409, {})), ["error", "Refused (409)."]);
});

test("busy needs the latest call's read-only echo before the same dialog can take focus and answer again", async () => {
	const { ask, options, button, replies, status } = panel();
	ask.update(dialog(), true);
	options()[0]!.click();
	const send = button("Send answer")!;
	send.focus();
	send.click();
	replies[0]!.resolve(reply(200, { outcome: "busy" }));
	await settle();
	ask.update(dialog("b"), true);
	assert.ok(send.disabled, "just reading the same dialog under another call does not unlock it");
	ask.update({ callId: "b", tool: "dialog", why: "sending" }, true);
	assert.equal(button("Send answer"), send);
	ask.update(dialog("c"), true);
	assert.equal(status().textContent, "The other answer was not taken; this one can go.");
	assert.equal(page.activeElement, send);
	assert.equal(send.disabled, false);
	ask.update({ callId: "c", tool: "dialog", why: "first" }, true);
	ask.update({ callId: "c", tool: "dialog", why: "changed" }, true);
	assert.equal(button("Send answer"), undefined);
	ask.update(dialog("d"), true);
	assert.equal(button("Send answer"), send);
	ask.update(dialog("d", "two"), true);
	assert.notEqual(button("Send answer"), send);
	assert.ok(button("Send answer")!.disabled);
});

test("all choices keep their numbers; only a box also refuses a pane, even on the local page", () => {
	const choices: Choice[] = [{ label: "Here", hereOnly: true }, { label: "Pane", next: "pane" }, { label: "Copy", localOnly: true }];
	for (const remote of [false, true]) {
		let box = false;
		const { ask, options, button, root } = panel(remote, () => box);
		ask.update(dialog("a", "local", choices), canAnswer("waiting"));
		assert.deepEqual(options().map(o => o.disabled), [remote, false, false]);
		box = true;
		ask.update(dialog("a", "box", choices), true);
		assert.deepEqual(options().map(o => o.disabled), [true, true, false]);
		assert.ok(button("Cancel"));
		ask.update(dialog("a", "pane", [choices[1]!]), true);
		assert.ok(options()[0]!.disabled);
		assert.ok(button("Cancel"), "the pane restriction does not forbid cancel");
		ask.update({ ...dialog("a", "secret", choices), tool: "secret_drop" }, true);
		assert.equal(ask.cancel(), false);
		assert.equal(root.all(el => el.tagName === "button").length, 0);
		assert.match(root.textContent, /not supported remotely/);
	}
});
