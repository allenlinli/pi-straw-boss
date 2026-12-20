import assert from "node:assert/strict";
import { test } from "node:test";
import { said } from "../gui/ask.ts";
import { resultOf } from "../gui/ask/flow.ts";

test("a received JSON null is not an empty object, even on a timeout", () => {
	for (const status of [200, 504]) {
		assert.throws(() => said({ ok: status === 200, status, body: JSON.parse("null") }), TypeError);
	}
});

test("a reply missing its body is not a lost POST", () => {
	const reply = JSON.parse('{"ok":true,"status":200}');
	assert.throws(() => said(reply), TypeError);
});

test("only a lost POST or an unconfirmed answer offers a retry", () => {
	const lost = resultOf();
	assert.equal(lost.kind, "unconfirmed");
	assert.ok(lost.done && lost.retry);
	assert.deepEqual(said({ ok: false, status: 504, body: {} }), ["error", "Not confirmed. Check the terminal.", true]);
	assert.deepEqual(said({ ok: false, status: 409, body: {} }), ["error", "Refused (409)."]);
	assert.deepEqual(said({ ok: true, status: 200, body: { outcome: "accepted" } }, true), ["ok", "Cancelled."]);
});
