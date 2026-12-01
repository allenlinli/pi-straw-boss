import assert from "node:assert/strict";
import { test } from "node:test";
import { deskMode, phoneHidden, settingsAllowed } from "../gui/desk.ts";

const page = (content?: string) => ({ querySelector: (selector: string) => (selector === 'meta[name="sb-desk"]' && content !== undefined ? { content } : null) }) as unknown as Pick<Document, "querySelector">;

test("the page is in desk mode only when the meta says 1", () => {
	assert.equal(deskMode(page("1")), true);
	assert.equal(deskMode(page()), false, "no meta");
	for (const other of ["", "0", "true", "yes"]) assert.equal(deskMode(page(other)), false, `content "${other}"`);
});

test("the Phone button is hidden in desk mode, and elsewhere only off this computer", () => {
	assert.equal(phoneHidden("127.0.0.1", true), true);
	assert.equal(phoneHidden("box.tail1.ts.net", true), true);
	assert.equal(phoneHidden("127.0.0.1", false), false, "without the marker nothing changes");
	assert.equal(phoneHidden("box.tail1.ts.net", false), true, "a paired device never had it");
});

test("the settings page's sections follow the page: own page both, desk window Server only, a paired device (tailnet or LAN name) neither", () => {
	assert.deepEqual(settingsAllowed("127.0.0.1", false), { phone: true, server: true });
	assert.deepEqual(settingsAllowed("127.0.0.1", true), { phone: false, server: true });
	assert.deepEqual(settingsAllowed("box.tail1.ts.net", false), { phone: false, server: false });
	assert.deepEqual(settingsAllowed("192.168.1.20", false), { phone: false, server: false });
	assert.deepEqual(settingsAllowed("box.tail1.ts.net", true), { phone: false, server: false });
});
