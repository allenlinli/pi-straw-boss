import { existsSync, lstatSync, readFileSync } from "node:fs";
import { devNull, homedir } from "node:os";
import { execFileSyncExe } from "../exe.mjs";
import { checkCar, parseSlip } from "./accept.ts";
import { carRepos, enclosingAppsDir, projectAppsDir, readAppIntegration } from "./appsconfig.ts";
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
export function receiptAcceptance(slip: string, cwd: string, checkout?: string): string[] {
	const { fields } = parseSlip(slip), app = fields.car!, dir = projectAppsDir(cwd) ?? enclosingAppsDir(cwd) ?? checkout ?? cwd;
	const config = readAppIntegration(dir, app);
	if (!config.ok) return [config.refusal];
	const expand = (path: string) => evidencePath(path, cwd, homedir());
	let raw: string | undefined;
	if (fields.accept && fields.accept.toLowerCase() !== "none") {
		try { raw = readInput(expand(fields.accept)); }
		catch (error) { return [`sb: cannot read --accept ${fields.accept}: ${(error as Error).message}`]; }
	}
	return checkCar(slip, raw, { appAccept: config.accept, exists: path => existsSync(expand(path)), isAncestor: ancestorIn(carRepos(dir, app, cwd)) });
}
