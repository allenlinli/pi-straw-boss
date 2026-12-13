import assert from "node:assert/strict";
import test from "node:test";
import { boardFromUrl } from "../gui/demo-board.ts";
import type { Net } from "../src/net.ts";

test("only ?board=pool adds three legacy pool rows to the demo board", () => {
	const now = Date.UTC(2026, 11, 13);
	function demo(search: string) {
		const net: Net = { bases: [] }, fetch = globalThis.fetch, location = Object.getOwnPropertyDescriptor(globalThis, "location");
		Object.defineProperty(globalThis, "location", { configurable: true, value: { search } });
		try {
			boardFromUrl(net, now, () => {});
			return net.pool;
		} finally {
			globalThis.fetch = fetch;
			if (location) Object.defineProperty(globalThis, "location", location);
			else Reflect.deleteProperty(globalThis, "location");
		}
	}
	for (const search of ["", "?board", "?board=unset"]) assert.equal(demo(search), undefined);
	const rows = demo("?board=pool");
	assert.equal(rows?.length, 3);
	assert.ok(rows?.every(r => !("ticket" in r) && !("waitsOn" in r)));
	assert.deepEqual(rows.map(r => [r.state, r.after]), [["open", 3], ["open", 2], ["claimed", undefined]]);
	assert.ok(rows[0]!.until! > now);
	assert.equal(rows[1]!.until, undefined);
	assert.equal(rows[2]!.kind, "standing");
	assert.ok(rows[2]!.holder && rows[2]!.due! > now);
});
