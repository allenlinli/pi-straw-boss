import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Link } from "../src/link/runtime.ts";
import { createServerLook } from "../src/server-look.ts";
import { PACKAGE, packageRoot } from "../src/server/version.ts";
import type { Kit } from "../src/state.ts";
import { World } from "./fakes.ts";

test("a look reads just the package manifest, once, and sees a replacement before the next start", t => {
	const root = packageRoot(), manifest = join(root, "package.json");
	const kit = { pi: { on() {} }, cfg: { env: process.env, version: "1.0.0" }, s: {}, guiDir: tmpdir(), me: () => "a" } as unknown as Kit;
	const look = createServerLook(kit, {});
	const paths: string[] = [], read = fs.readFileSync;
	let name = PACKAGE, version = "1.1.0";
	t.mock.method(fs, "readFileSync", (path: string, encoding: "utf8") => {
		if (String(path).endsWith("package.json")) paths.push(path);
		return path === manifest ? JSON.stringify({ name, version }) : read(path, encoding);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(look.ctx().version, "1.1.0");
		version = "0.9.0";
		assert.equal(look.ctx().version, "0.9.0");
		assert.deepEqual(paths, [manifest, manifest]);
		name = "another-package";
		assert.throws(() => look.ctx(), /pi-straw-boss/, "never launch another package's CLI");
	} finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("one policy read per link look, including a change between looks", async () => {
	const world = new World();
	try {
		let link!: Link, reads = 0, policy = "{}";
		world.agent({ id: "a", tab: "wA:t1", pane: "wA:p1", deps: { link: {
			created: instance => { link = instance; },
			policy: { uid: 501, stat: () => ({ uid: 0, symlink: false }), writable: () => false, read: () => { reads++; return policy; } },
		} } });
		reads = 0;
		link.look();
		assert.equal(reads, 1);
		policy = '{"unattended":true}';
		assert.equal(link.inUse(), true);
		assert.equal(reads, 2);
		policy = "{}";
		assert.equal(link.inUse(), false);
		assert.equal(reads, 3);
	} finally { await world.stopAll(); }
});
