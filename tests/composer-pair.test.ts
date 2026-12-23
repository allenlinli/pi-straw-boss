import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { El, page, sessionGlobals } from "./fake-dom.ts";
import type { Answer } from "../gui/post.ts";

// Two composers of one session on one page: Dashboard's comms stay mounted under Zen, and Zen's session for company under Dashboard. They hold one draft and one send (zen-review-2-F002).
sessionGlobals();
const kept = new Map<string, string>();
let refuse = false;
const guard = <T>(use: () => T) => { if (refuse) throw new Error("denied"); return use(); };
Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: (k: string) => guard(() => kept.get(k) ?? null), setItem: (k: string, v: string) => guard(() => void kept.set(k, v)), removeItem: (k: string) => guard(() => void kept.delete(k)) } });
const { mountComposer } = await import("../gui/composer.ts");
const { m } = await import("../gui/paraglide/messages.js");

const unit = { name: "billing-main", control: true, live: true, mark: "idle" as const, online: true };
const settle = () => new Promise((done) => setImmediate(done));
let posts: { from: string; action: string; body: Record<string, unknown>; reply(status: number, body?: Record<string, unknown>): Promise<unknown> }[] = [];
function composer(from: string, key = "s") {
	const root = new El("div");
	page.body.append(root);
	const c = mountComposer(root as never, key, (action, body) => new Promise<Answer>((done) => void posts.push({ from, action, body, reply: (status, answer = {}) => (done({ ok: status < 400, status, body: answer as Answer["body"] }), settle()) })));
	c.update(unit);
	const box = c.box as unknown as El;
	return { root, box, take: c.takeQueue, note: () => root.querySelector(".cmp-note")!.textContent, typed: (text: string) => { box.value = text; box.bubble("input"); }, enter: () => box.bubble("keydown", { key: "Enter" }) };
}
beforeEach(() => {
	page.body.replaceChildren();
	kept.clear();
	[posts, refuse] = [[], false];
});

test("a message sent from one is gone from the other, whichever was there first, and Enter there sends nothing", async () => {
	const zen = composer("zen"), other = composer("zen", "another session");
	zen.typed("deploy it to production now");
	const dash = composer("dash");
	assert.equal(dash.box.value, "deploy it to production now");
	dash.enter();
	zen.enter();
	assert.deepEqual(posts.map((p) => [p.from, p.body.text]), [["dash", "deploy it to production now"]], "a send on its way is both composers'");
	await posts[0]!.reply(200);
	assert.deepEqual([dash.box.value, zen.box.value, kept.get("sb-draft:s"), zen.note()], ["", "", undefined, ""]);
	zen.enter();
	assert.equal(posts.length, 1);
	zen.typed("and the other way");
	zen.enter();
	await posts[1]!.reply(200);
	assert.deepEqual([dash.box.value, zen.box.value], ["", ""]);
	assert.equal(other.box.value, "", "another session's box is its own");
});

test("what is typed in one is in the other, so nothing longer is overwritten; what is typed during a send stays, once", async () => {
	const zen = composer("zen"), dash = composer("dash");
	zen.typed("ok");
	dash.typed("ok\nok, and the second half");
	assert.equal(zen.box.value, "ok\nok, and the second half");
	dash.typed("ok");
	dash.enter();
	zen.typed("ok\nok, one more");
	await posts[0]!.reply(200);
	assert.deepEqual([zen.box.value, dash.box.value, kept.get("sb-draft:s")], ["ok, one more", "ok, one more", "ok, one more"], "the sent words leave once, not once for each box");
});

test("a refusal keeps the words in both, each says why, and a route that left settles the one that stayed", async () => {
	const zen = composer("zen"), dash = composer("dash");
	dash.typed("hello");
	dash.enter();
	await posts[0]!.reply(409, { reason: "It waits on a dialog." });
	assert.deepEqual([zen.box.value, dash.box.value, zen.note(), dash.note()], ["hello", "hello", "It waits on a dialog.", "It waits on a dialog."]);
	dash.enter();
	dash.root.remove(); // Dashboard went to another route before the answer
	await posts[1]!.reply(200);
	assert.deepEqual([zen.box.value, kept.get("sb-draft:s")], ["", undefined]);
});

test("a storage that refuses: each box keeps its text, and the two still hold one draft", async () => {
	refuse = true;
	const zen = composer("zen");
	zen.typed("kept in the box only");
	const dash = composer("dash");
	assert.deepEqual([zen.box.value, dash.box.value], ["kept in the box only", "kept in the box only"]);
	dash.enter();
	await posts[0]!.reply(504);
	assert.deepEqual([zen.box.value, dash.box.value], ["kept in the box only", "kept in the box only"], "not confirmed: the words stay");
	dash.enter();
	await posts[1]!.reply(200);
	assert.deepEqual([zen.box.value, dash.box.value], ["", ""]);
});

test("the queue taken back from one is in both, also when the one that asked has gone", async () => {
	const zen = composer("zen"), dash = composer("dash");
	zen.typed("draft");
	void dash.take();
	await posts[0]!.reply(200, { text: "queued" });
	assert.deepEqual([zen.box.value, dash.box.value, kept.get("sb-draft:s")], ["queued\n\ndraft", "queued\n\ndraft", "queued\n\ndraft"]);
	assert.equal(dash.note(), m.edit_taken());
	void dash.take();
	dash.root.remove();
	await posts[1]!.reply(200, { text: "more" });
	assert.deepEqual([zen.box.value, kept.get("sb-draft:s")], ["more\n\nqueued\n\ndraft", "more\n\nqueued\n\ndraft"]);
});
