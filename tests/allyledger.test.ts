import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { THREAD_MAX_AGE_MS } from "../src/link/store.ts";
import { createAllyLedger, readDelivery, sealInbox, writeDelivery } from "../src/server/allyledger.ts";
import type { Slot } from "../src/server/record.ts";
import type { AllyItem, AllyPort } from "../src/server/runtypes.ts";

// The delivery ledger of the link inbox's messages (docs/specs/2026-11-29-tower-delivery.md, (a) and (c)): a row outlives a look at the inbox that lists nothing for a moment, so neither what a run settled nor the level a message
// was handed over under is forgotten by it; and the trust gate drops a returned message whose sender fell below that level, wherever it is read.

const item = (id: string, device = "d1"): AllyItem => ({ id, device, label: "Mac", short: "abcdef", team: "t1", teamName: "T", fromWorkspace: "w", replyExpected: false, text: `message ${id}`, at: 0 });
const world = () => {
	const slot = { dir: mkdtempSync(join(tmpdir(), "psb-al-")) } as Slot, inbox: AllyItem[] = [], taken: string[] = [], level = new Map<string, string>();
	let clock = 1_000_000;
	const ally = { inbox: sealInbox({ waiting: () => inbox.filter((i) => !taken.includes(i.id)), thread: () => [] }), taken: async (id: string) => void taken.push(id), standing: (device: string) => ({ level: level.get(device) ?? "reply" }), project: () => undefined, allyLine: () => "" } as unknown as AllyPort;
	const ledger = createAllyLedger({ slot, ally, now: () => clock, log: { line() {} } as never, error() {} });
	return { slot, inbox, taken, level, ledger, listed: () => inbox.filter((i) => !taken.includes(i.id)), advance: (ms: number) => void (clock += ms) };
};

test("a row whose message the inbox does not list for a moment is kept: one a run settled for ten minutes, any other as long as the thread keeps the message", () => {
	const w = world();
	writeDelivery(w.slot, "wA", { id: "x1", state: "settled", team: "t1", level: "forward", returns: 0, at: new Date(1_000_000).toISOString() });
	writeDelivery(w.slot, "wA", { id: "x2", state: "returned", team: "t1", level: "dispatch", returns: 1, at: new Date(1_000_000).toISOString() });
	w.ledger.sweep("wA", "sb-tower-wa");
	assert.ok(readDelivery(w.slot, "wA", "x1") && readDelivery(w.slot, "wA", "x2"), "an empty listing now is no proof the messages are gone");
	w.advance(10 * 60_000 + 1);
	w.ledger.sweep("wA", "sb-tower-wa");
	assert.equal(readDelivery(w.slot, "wA", "x1"), undefined);
	assert.equal(readDelivery(w.slot, "wA", "x2")?.level, "dispatch", "the level it was handed over under stays");
	w.advance(24 * 3600_000);
	w.ledger.sweep("wA", "sb-tower-wa");
	assert.equal(readDelivery(w.slot, "wA", "x2")?.level, "dispatch", "a day later the device's thread may still show it");
	w.advance(THREAD_MAX_AGE_MS);
	w.ledger.sweep("wA", "sb-tower-wa");
	assert.equal(readDelivery(w.slot, "wA", "x2"), undefined);
});

test("the gate drops a returned message whose sender fell below the level it was handed over under, and passes one a run holds or that was never handed over", async () => {
	const w = world();
	w.inbox.push(item("x1"), item("x2"), item("x3"));
	w.level.set("d1", "forward");
	w.ledger.offered("wA", "x1", { run: "r1", device: "d1", team: "t1", level: "forward" });
	w.ledger.offered("wA", "x2", { run: "r1", device: "d1", team: "t1", level: "forward" });
	w.ledger.returned("wA", "x1", true);
	w.level.set("d1", "reply");
	assert.deepEqual(w.ledger.admit("wA", "sb-tower-wa", w.listed(), "r1").map((i) => i.id), ["x2", "x3"], "x2 is r1's own; x3 was never handed over");
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(w.taken, ["x1"]);
	assert.equal(readDelivery(w.slot, "wA", "x1")?.dropped, true);
	assert.deepEqual(w.ledger.admit("wA", "sb-tower-wa", w.listed()).map((i) => i.id), ["x3"], "x2 is kept from any other run while r1 holds it");
});

test("MIDRUN4-F001 (I5): the thread shows no row of a message the gate dropped, also after the inbox stopped listing it, or would drop now; a settled message and this computer's own rows stay", () => {
	const w = world(), at = new Date(1_000_000).toISOString();
	const row = (id: string, dir: "in" | "out" = "in") => ({ dir, at: 0, id, kind: "tower", text: `text ${id}` });
	writeDelivery(w.slot, "wA", { id: "dropped", state: "settled", dropped: true, team: "t1", level: "forward", returns: 1, at });
	writeDelivery(w.slot, "wA", { id: "settled", state: "settled", team: "t1", level: "forward", returns: 0, at });
	writeDelivery(w.slot, "wA", { id: "lowered", state: "returned", device: "d1", team: "t1", level: "forward", returns: 1, at });
	writeDelivery(w.slot, "wA", { id: "other", state: "offered", run: "r2", device: "d1", team: "t1", level: "reply", returns: 0, at });
	writeDelivery(w.slot, "wA", { id: "mine", state: "offered", run: "r1", device: "d1", team: "t1", level: "reply", returns: 0, at });
	w.level.set("d1", "reply");
	const rows = [row("dropped"), row("settled"), row("lowered"), row("other"), row("mine"), row("never"), row("lowered", "out")];
	const shown = () => w.ledger.visible("wA", "d1", rows, "r1").map((m) => `${m.dir}:${m.id}`);
	assert.deepEqual(shown(), ["in:settled", "in:mine", "in:never", "out:lowered"]);
	assert.deepEqual(w.taken, [], "reading the thread drops nothing itself");
	w.advance(10 * 60_000 + 1);
	w.ledger.sweep("wA", "sb-tower-wa");
	assert.equal(readDelivery(w.slot, "wA", "settled"), undefined, "a settle goes once the inbox no longer lists it");
	assert.deepEqual(shown(), ["in:settled", "in:mine", "in:never", "out:lowered"], "the dropped row is kept, so its message stays hidden");
});

test("MIDRUN6 (I5): the pick of the ledger's items is handed a message's id and device, never what it says: only the gate's answer carries the text", () => {
	const w = world();
	w.inbox.push(item("x1"));
	const seen: unknown[] = [];
	assert.deepEqual(w.ledger.items("wA", "sb-tower-wa", (i) => (seen.push(i), true)).map((i) => i.text), ["message x1"]);
	assert.deepEqual(seen, [{ id: "x1", device: "d1" }]);
	// @ts-expect-error the pick's message has no text to read
	w.ledger.items("wA", "sb-tower-wa", (i) => i.text === "");
});
