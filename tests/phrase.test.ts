import assert from "node:assert/strict";
import test from "node:test";
import { phrase } from "../src/server/phrase.ts";

test("phrase never splits a surrogate pair at the UTF-16 budget", () => {
	assert.equal(phrase("a😀", 2), "a");
	assert.equal(phrase("a😀", 3), "a😀");
	assert.equal(phrase("a😀b", 2, "codePoints"), "a😀");
	const prefix = "a".repeat(299);
	assert.equal(phrase(`${prefix}😀!`, 300), prefix);
});
