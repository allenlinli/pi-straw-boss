import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DELIVERY_ENTRY, registerDeliverySeen, secondDelivery } from "../src/deliveryseen.ts";
import { stamp } from "../src/header.ts";
import type { Slot } from "../src/server/record.ts";
import { openSeen } from "../src/server/towerseen.ts";

// The receivers of a tower's idempotent sends (docs/specs/2026-11-29-tower-delivery.md, (b), I4): a second message from the same sender with the same delivery id is a second try of one delivery, whatever its message id and text.
// A tower identity of the sb server keeps the id in its dedupe ledger (towerseen.ts); every other pi keeps it in its session (deliveryseen.ts).

const DLV = "0123456789abcdef";
const line = (text: string, dlv?: string) => stamp({ from: { id: "sb-tower-wa", name: "tower · Alpha", role: "tower" }, kind: "tower_send", scope: "tower", to: [{ id: "sb-tower-wb", name: "Beta", role: "tower" }], reply: false, ...(dlv ? { dlv } : {}) }, text);

test("a tower identity takes a second message with a delivery id it has from that sender as seen, after a restart too, and no other sender's", () => {
	const slot = { dir: mkdtempSync(join(tmpdir(), "psb-dlv-")) } as Slot, now = () => 1_000_000;
	const seen = openSeen(slot, "wB", now);
	assert.equal(seen.check("sb-tower-wa", "m1", line("the slip", DLV)), "new");
	seen.add("sb-tower-wa", "m1", line("the slip", DLV));
	assert.equal(seen.check("sb-tower-wa", "m2", line("the slip, sent again by the next run", DLV)), "seen", "another message id and text: the same delivery");
	assert.equal(seen.check("sb-tower-wc", "m2", line("the slip", DLV)), "new", "the id is the sender's own");
	assert.equal(seen.check("sb-tower-wa", "m3", line("an answer with no delivery id")), "new");
	assert.equal(openSeen(slot, "wB", now).check("sb-tower-wa", "m4", line("again after a restart", DLV)), "seen", "kept on disk");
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
