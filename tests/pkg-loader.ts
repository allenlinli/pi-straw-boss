import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

// pi-todo-ledger and pi-team-work ship TypeScript source, which pi loads and Node refuses to strip under node_modules (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING, as pbs-loader.ts). A test that runs the real tools imports this first.
registerHooks({
	load(url, context, next) {
		if (url.startsWith("file:") && url.endsWith(".ts") && /\/node_modules\/pi-(?:todo-ledger|team-work)\//.test(url)) return { format: "module", shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8")) };
		return next(url, context);
	},
});
