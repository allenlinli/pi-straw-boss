import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const out = resolve(process.argv[2]), tool = join(homedir(), ".agents/skills/statechart/scripts/statechart");
const fixes = ["Exit", "Before", "Once", "Pending", "Keep"];
mkdirSync(out, { recursive: true });
for (const name of ["small", "full", "today", ...fixes]) {
	const selected = fixes.filter(f => f !== name && (name !== "today" || f !== "Before"));
	const cfg = join(out, `${name}.cfg`);
	writeFileSync(cfg, `SPECIFICATION Spec\nCONSTANTS Failures = ${name === "small" ? "FALSE" : "TRUE"}\n  Fixes = {${selected.map(f => JSON.stringify(f)).join(", ")}}\nCHECK_DEADLOCK FALSE\nINVARIANTS Confirmed Exact NoReplay Review\n`);
	const result = spawnSync(tool, [join(import.meta.dirname, "CrashHold.tla"), "--view", join(import.meta.dirname, "view.mjs"), "--config", cfg, "--out", join(out, name)], { stdio: "inherit" });
	if (result.status !== (selected.length === fixes.length ? 0 : 1)) throw result.error ?? new Error(`${name}: ${result.status}`);
}
