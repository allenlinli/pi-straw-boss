import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DELIVERY_ENTRY, registerDeliverySeen, secondDelivery } from "../src/deliveryseen.ts";
import { stamp } from "../src/header.ts";
import type { Slot } from "../src/server/record.ts";
import { openSeen } from "../src/server/towerseen.ts";
import { towerDir } from "../src/server/towerstore.ts";

// The receivers of a tower's idempotent sends (docs/specs/2026-11-29-tower-delivery.md, (b), I4): a second message from the same sender with the same delivery id is a second try of one delivery, whatever its message id and text.
// A tower identity of the sb server keeps the id in its dedupe ledger (towerseen.ts); every other pi keeps it in its session (deliveryseen.ts).

const DLV = "0123456789abcdef";
const line = (text: string, dlv?: string) => stamp({ from: { id: "sb-tower-wa", name: "tower · Alpha", role: "tower" }, kind: "tower_send", scope: "tower", to: [{ id: "sb-tower-wb", name: "Beta", role: "tower" }], reply: false, ...(dlv ? { dlv } : {}) }, text);

test("a tower identity takes a second message with a delivery id it has from that sender as seen, after a restart too, and no other sender's", () => {
	const slot = { dir: mkdtempSync(join(tmpdir(), "psb-dlv-")) } as Slot, now = () => 1_000_000;
	const seen = openSeen(slot, "wB", now);
	assert.equal(seen.check("sb-tower-wa", "m1", line("the slip", DLV)), "new");
	seen.add("sb-tower-wa", "m1", line("the slip", DLV));
	assert.equal(seen.check("sb-tower-wa", "m2", line("the slip", DLV)), "seen", "another message id, the same text: the same delivery");
	assert.equal(seen.check("sb-tower-wc", "m2", line("the slip", DLV)), "new", "the id is the sender's own");
	assert.equal(seen.check("sb-tower-wa", "m3", line("an answer with no delivery id")), "new");
	assert.equal(openSeen(slot, "wB", now).check("sb-tower-wa", "m4", line("the slip", DLV)), "seen", "kept on disk");
});

test("MIDRUN4-F010: the same delivery id with other text is no second delivery: it is reused, queued as new, and its own retries are seen; a row of the build before takes any text", () => {
	const slot = { dir: mkdtempSync(join(tmpdir(), "psb-dlv-")) } as Slot, now = () => 1_000_000;
	const seen = openSeen(slot, "wB", now);
	seen.add("sb-tower-wa", "m1", line("FE2 is cut", DLV));
	assert.equal(seen.check("sb-tower-wa", "m2", line("and v8.19.0 is tagged", DLV)), "reused");
	seen.add("sb-tower-wa", "m2", line("and v8.19.0 is tagged", DLV));
	assert.equal(seen.check("sb-tower-wa", "m3", line("and v8.19.0 is tagged", DLV)), "seen", "the second text has a row of its own");
	assert.equal(openSeen(slot, "wB", now).check("sb-tower-wa", "m4", line("FE2 is cut", DLV)), "seen", "and the first keeps its own");
	mkdirSync(towerDir(slot, "wC"), { recursive: true });
	writeFileSync(join(towerDir(slot, "wC"), "seen.jsonl"), `${JSON.stringify({ from: "sb-tower-wa", base: `dlv:${DLV}`, hash: "", at: 1_000_000 })}\n`, { flag: "w" });
	assert.equal(openSeen(slot, "wC", now).check("sb-tower-wa", "m5", line("any text at all", DLV)), "seen");
});

/** A pi with the hooks deliveryseen.ts registers, its session entries, and what it appended. */
const fakePi = (entries: unknown[] = []) => {
	const on = new Map<string, (event: unknown, ctx: unknown) => unknown>(), appended: unknown[] = [];
	const pi = { on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => void on.set(name, fn), appendEntry: (customType: string, data: unknown) => void (appended.push(data), entries.push({ type: "custom", customType, data })) };
	registerDeliverySeen(pi as never, () => 5_000);
	const start = () => on.get("session_start")!({}, { sessionManager: { getEntries: () => entries } });
	const context = (messages: unknown[]) => on.get("context")!({ messages }, {}) as { messages: { content: unknown }[] } | undefined;
	return { start, context, appended, entries };
};
const injected = (id: string, text: string, from = "sb-tower-wa") => ({ role: "custom", customType: "intercom_message", content: `**From tower**\n\n${text}`, display: true, details: { from: { id: from }, bodyText: text, message: { id, content: { text } } } });

test("a main's sb keeps the first message of a delivery id for the model and reads a later copy as a second delivery, also after a compaction folded the first away", () => {
	const pi = fakePi();
	pi.start();
	const one = injected("b1", line("the slip", DLV)), two = injected("b2", line("the slip", DLV)), other = injected("b3", line("the slip", DLV), "sb-tower-wc");
	assert.equal(pi.context([one]), undefined, "the first copy is left alone");
	const got = pi.context([one, two, other])!;
	assert.deepEqual(got.messages.map((m) => m.content), [one.content, secondDelivery(DLV), other.content]);
	assert.equal(pi.appended.length, 2, "one record per sender and id");
	const later = fakePi(pi.entries);
	later.start();
	assert.deepEqual(later.context([two])!.messages.map((m) => m.content), [secondDelivery(DLV)], "the first carrier is on the session's record");
	assert.equal(later.entries.filter((e) => (e as { customType?: string }).customType === DELIVERY_ENTRY).length, 2);
});

test("MIDRUN4-F010: a main's sb keeps a message with a delivery id it has and other text as it came: it is no second delivery", () => {
	const pi = fakePi();
	pi.start();
	const one = injected("b1", line("FE2 is cut", DLV)), two = injected("b2", line("and v8.19.0 is tagged", DLV)), three = injected("b3", line("and v8.19.0 is tagged", DLV));
	assert.deepEqual(pi.context([one, two, three])!.messages.map((m) => m.content), [one.content, two.content, secondDelivery(DLV)]);
});
