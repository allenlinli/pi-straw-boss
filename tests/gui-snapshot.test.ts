import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { parseSync, Visitor } from "vite";
import { headDemo } from "../gui/demo-head.ts";
import { bandModel } from "../gui/headband.ts";
import { buildNet } from "../src/net.ts";

test("the live and demo heads show the same band before the head opens", () => {
	const live = buildNet({
		workspaces: [], sessions: [], panes: [], children: () => [],
		head: { key: "sb-head", asks: () => [], chapters: () => [], said: () => undefined, line: () => undefined },
	});
	assert.ok(live.head);
	const band = bandModel(live.head, 1000);
	assert.equal(band.absent, true);
	assert.deepEqual(bandModel(headDemo("absent", 1000), 1000), band);
});

test("GUI snapshot types come from the browser contract, never the assemblers", () => {
	const root = resolve(import.meta.dirname, ".."), consumers = new Set<string>();
	const assemblers = new Set(["net", "nethead"].map(name => resolve(root, "src", name)));
	const contract = resolve(root, "src/contracts/snapshot");
	for (const file of globSync("gui/**/*.ts", { cwd: root, exclude: ["gui/paraglide/**"] })) {
		const path = resolve(root, file);
		const { program, errors } = parseSync(file, readFileSync(path, "utf8"));
		assert.deepEqual(errors, [], file);
		function check(source: string, typeOnly: boolean) {
			const target = resolve(dirname(path), source.replace(/\.[jt]s$/, ""));
			assert.ok(!assemblers.has(target), `${file} imports the assembler ${source}`);
			if (target === contract) {
				assert.ok(typeOnly, `${file} imports snapshot types at runtime`);
				consumers.add(path);
			}
		}
		new Visitor({
			ImportDeclaration: node => check(node.source.value, node.importKind === "type"),
			TSImportType: node => check(node.source.value, true),
			ExportNamedDeclaration(node) { if (node.source) check(node.source.value, node.exportKind === "type"); },
			ExportAllDeclaration: node => check(node.source.value, node.exportKind === "type"),
		}).visit(program);
	}
	for (const file of ["stream.ts", "fixture.ts", "demo-head.ts", "headband.ts"]) assert.ok(consumers.has(resolve(root, "gui", file)), file);
});
