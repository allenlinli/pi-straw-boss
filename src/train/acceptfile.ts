import { existsSync, lstatSync, readFileSync } from "node:fs";
import { devNull, homedir } from "node:os";
import { execFileSyncExe } from "../exe.mjs";
import { checkAcceptRef, checkEvidence } from "./accept.ts";
import type { SlipFacts } from "./cars.ts";
import { carRepos, readAppIntegration } from "./appsconfig.ts";
import { evidencePath } from "./evidencepath.ts";

/** Bounded regular-file inputs to `train check` and to receipt. */
export function readInput(file: string): string {
	const stat = lstatSync(file);
	if (!stat.isFile()) throw new Error("not a regular file");
	if (stat.size > 256 * 1024) throw new Error("more than 256 KB");
	return readFileSync(file, "utf8");
}

/** Only an entry citing a delta needs ancestry; the ordinary receipt spawns nothing. */
export const ancestorIn = (repos: readonly string[]) => (older: string, newer: string): boolean => repos.some(cwd => {
	try {
		execFileSyncExe("git", ["--no-replace-objects", "-c", "core.commitGraph=false", "merge-base", "--is-ancestor", older, newer], { cwd, stdio: "ignore", timeout: 15_000, killSignal: "SIGKILL", env: { ...process.env, GIT_GRAFT_FILE: devNull } });
		return true;
	} catch { return false; }
});

/** Run the CLI's slip/evidence checks on the stamped forward. Relative evidence is the integrator's, not the server's. */
export function receiptAcceptance({ accept, app, head }: SlipFacts, cwd: string, dir: string): string[] {
	const config = readAppIntegration(dir, app);
	if (!config.ok) return [config.refusal];
	const expand = (path: string) => evidencePath(path, cwd, homedir());
	if (!accept || accept.toLowerCase() === "none") return checkAcceptRef(accept, config.accept);
	if (!/\.json$/i.test(accept)) return [`sb: accept: ${accept} is not an evidence file (.json)`];
	let raw: string;
	try { raw = readInput(expand(accept)); }
	catch (error) { return [`sb: cannot read --accept ${accept}: ${(error as Error).message}`]; }
	return checkEvidence(raw, { head, appAccept: config.accept, exists: path => existsSync(expand(path)), isAncestor: ancestorIn(carRepos(dir, app, cwd)) });
}
