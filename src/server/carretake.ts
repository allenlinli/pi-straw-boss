import { parseSlip } from "../train/accept.ts";
import { carRepos, readAppIntegration } from "../train/appsconfig.ts";
import { readYard, yardPath } from "../train/board.ts";
import { type CarFile, endOf, type SlipFacts } from "../train/cars.ts";
import { type Retained, type Tier, declarationRefusal } from "../train/risk.ts";
import type { BookDeps } from "./carcontext.ts";

/** Whitelist test source names, not directories: a build script or production module under tests/ does not qualify. */
const testPath = (path: string) => !/[\x00-\x1f\x7f]/.test(path) && /(?:^|\/)(?:[^/]+\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)|[^/]+_test\.go|(?:test_[^/]+|[^/]+_test)\.py|[^/]+Tests\.cs)$/.test(path);

/** --no-renames exposes both ends of a move; --raw supplies modes, so links and submodules never qualify. */
export function testsOnly(raw: string): boolean {
	const parts = raw.split("\0");
	if (parts.pop() !== "" || parts.length === 0 || parts.length % 2) return false;
	return parts.every((s, i) => i % 2 ? testPath(s) : /^:(?:100(?:644|755)|000000) (?:100(?:644|755)|000000) [0-9a-f]+ [0-9a-f]+ [AMD]$/.test(s));
}

export async function retakeWeight(d: BookDeps, lives: Iterable<{ file: CarFile; slip?: string }>, project: string, integrator: string, slip: SlipFacts, cwd: string, dir: string): Promise<Retained | undefined> {
	if (!slip.risk) return;
	const tickets = JSON.stringify([...slip.tickets].sort());
	const previous = [...lives].filter(({ file }) => file.states[0]?.by.session === integrator && file.coordinator === slip.coordinator && file.app === slip.app && JSON.stringify([...file.car.tickets].sort()) === tickets).sort((a,b) => b.file.states.at(-1)!.at.localeCompare(a.file.states.at(-1)!.at))[0];
	if (!previous) return;
	const { file } = previous, end = endOf(file), head = file.car.head;
	if (!end || (end.state !== "returned" && end.state !== "dropped") || head === slip.head) return;
	const config = readAppIntegration(dir, slip.app);
	if (!config.ok || config.sizing?.budget === undefined) return;
	const train = end.carrier ?? file.states.find(s => s.state === "received")?.train, yard = readYard(yardPath(d.stateDir, project));
	const row = yard.ok ? yard.yard.trains.find(t => t.app === slip.app && t.code === train)?.cars.find(c => c.head === head) : undefined;
	const declaration = previous.slip && parseSlip(previous.slip).fields.risk;
	const tier = row?.risk?.tier ?? file.retained?.tier ?? (declaration && !declarationRefusal(declaration, head) ? declaration.split(" ")[0] as Tier : undefined);
	if (!tier) return;
	for (const repo of carRepos(dir, slip.app, cwd)) {
		try {
			const diff = await d.git(repo, ["diff", "--raw", "-z", "--no-ext-diff", "--no-relative", "--no-renames", "--ignore-submodules=none", head, slip.head, "--"]);
			return testsOnly(diff) ? { head, tier } : undefined;
		} catch { /* unavailable comparison never grants the exception */ }
	}
}
