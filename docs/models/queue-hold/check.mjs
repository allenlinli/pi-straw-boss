import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url)), out = resolve(process.argv[2] ?? "check");
const tool = join(homedir(), ".agents/skills/statechart/scripts/statechart");
const fixes = ["Check", "Exact", "Fence", "Park", "Keep"];
for (const name of ["small", "full", ...fixes]) {
	const selected = fixes.filter(f => f !== name);
	mkdirSync(out, { recursive: true });
	const cfg = join(out, `${name}.cfg`);
	writeFileSync(cfg, `SPECIFICATION Spec\nCONSTANTS Failures = ${name === "small" ? "FALSE" : "TRUE"}\n  Fixes = {${selected.map(f => JSON.stringify(f)).join(", ")}}\nCHECK_DEADLOCK FALSE\nINVARIANTS Checked Retained NoReplay\n`);
	const result = spawnSync(tool, [join(root, "QueueHold.tla"), "--view", join(root, "view.mjs"), "--config", cfg, "--out", join(out, name)], { stdio: "inherit" });
	if (result.status !== (selected.length === fixes.length ? 0 : 1)) throw result.error ?? new Error(`${name}: ${result.status}`);
}
