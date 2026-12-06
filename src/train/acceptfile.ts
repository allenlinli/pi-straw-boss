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

const ancestryArgs = (older: string, newer: string) => ["--no-replace-objects", "-c", "core.commitGraph=false", "merge-base", "--is-ancestor", older, newer];
/** The standalone CLI's checker. The long-lived server uses its async git below. */
export const ancestorIn = (repos: readonly string[]) => (older: string, newer: string): boolean => repos.some(cwd => {
	try {
		execFileSyncExe("git", ancestryArgs(older, newer), { cwd, stdio: "ignore", timeout: 15_000, killSignal: "SIGKILL", env: { ...process.env, GIT_GRAFT_FILE: devNull } });
		return true;
	} catch { return false; }
});

/** Run the CLI's slip/evidence checks on the stamped forward. Relative evidence is the integrator's, not the server's. */
export async function receiptAcceptance({ accept, app, head }: SlipFacts, cwd: string, dir: string, git: (cwd: string, args: string[], env?: Record<string, string>) => Promise<string>): Promise<string[]> {
	const config = readAppIntegration(dir, app);
	if (!config.ok) return [config.refusal];
	const expand = (path: string) => evidencePath(path, cwd, homedir());
	if (!accept || accept.toLowerCase() === "none") return checkAcceptRef(accept, config.accept);
	if (!/\.json$/i.test(accept)) return [`sb: accept: ${accept} is not an evidence file (.json)`];
	let raw: string;
	try { raw = readInput(expand(accept)); }
	catch (error) { return [`sb: cannot read --accept ${accept}: ${(error as Error).message}`]; }
	const options = { head, appAccept: config.accept, exists: (path: string) => existsSync(expand(path)) };
	const queries = new Set<string>(), proven = new Set<string>();
	// Let the validator identify precisely which delta entries need git. Do not reparse another schema or fan out processes per entry.
	const initial = checkEvidence(raw, { ...options, isAncestor: older => { if (typeof older === "string") queries.add(older); return false; } });
	if (!queries.size) return initial;
	const repos = carRepos(dir, app, cwd);
	for (const older of queries) for (const repo of repos) {
		try { await git(repo, ancestryArgs(older, head), { GIT_GRAFT_FILE: devNull }); proven.add(older); break; }
		catch { /* the next repository may hold the car's commits */ }
	}
	return checkEvidence(raw, { ...options, isAncestor: older => proven.has(older) });
}
