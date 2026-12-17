import { build } from "esbuild";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Herdr links the plugin directory without npm or Pi. Ship the same replay code as the extension.
const root = fileURLToPath(new URL("../", import.meta.url));
export async function herdrLedger(write = false) {
	const result = await build({
		absWorkingDir: root, entryPoints: ["src/todo/replay.ts"], outfile: "herdr-plugin/ledger-replay.mjs",
		bundle: true, format: "esm", platform: "node", target: "node18", write,
		banner: { js: "// Generated from src/todo/replay.ts by node scripts/build-herdr-ledger.mjs. Do not edit." },
	});
	return result.outputFiles?.[0]?.text;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await herdrLedger(true);
