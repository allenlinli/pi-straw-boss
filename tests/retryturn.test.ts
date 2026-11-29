import assert from "node:assert/strict";
import { test } from "node:test";
import { retryTurns } from "../src/retryturn.ts";

test("a retry challenge requires the exact pending call, still local when challenged, once only", async () => {
	const intents = retryTurns();
	let local = true, ended = "";
	await intents.run(() => local, async turn => {
		assert.equal(intents.take("another call"), false);
		local = false; // Straw Link steered this call after it began
		assert.equal(intents.take(turn), false);
	});
	await intents.run(() => true, async turn => {
		assert.equal(intents.take(turn), true);
		assert.equal(intents.take(turn), false);
	});
	await intents.run(() => true, async turn => { ended = turn; });
	assert.equal(intents.take(ended), false);
});
