import { carRepos, readAppIntegration } from "../train/appsconfig.ts";
import { readYard, yardPath } from "../train/board.ts";
import { type CarFile, endOf, type Forward, type SlipFacts } from "../train/cars.ts";
import { bumpedTier, heavierTier, type Tier, declarationRefusal } from "../train/risk.ts";
import { isCode } from "../train/spec.ts";
import type { BookDeps } from "./carcontext.ts";

/** Whitelist test source names, not directories: a build script or production module under tests/ does not qualify. */
const testPath = (path: string) => !/[\x00-\x1f\x7f]/.test(path) && /(?:^|\/)(?:[^/]+\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)|[^/]+_test\.go|(?:test_[^/]+|[^/]+_test)\.py|[^/]+Tests\.cs)$/.test(path);

/** --no-renames exposes both ends of a move; --raw supplies modes, so links and submodules never qualify. */
export function testsOnly(raw: string): boolean {
	const parts = raw.split("\0");
	if (parts.pop() !== "" || parts.length === 0 || parts.length % 2) return false;
	return parts.every((s, i) => i % 2 ? testPath(s) : /^:(?:100(?:644|755)|000000) (?:100(?:644|755)|000000) [0-9a-f]+ [0-9a-f]+ [AMD]$/.test(s));
}

/** Only the book holds a checked handover. Never read it from a saved car file. */
export interface ReceiptLife { file: CarFile; handover?: { session: string; path: readonly string[]; forward: Forward } }
export const holderOf = (life: ReceiptLife) => life.handover?.session ?? life.file.states[0]?.by.session;

export type ReceiptWeight = Pick<CarFile, "effectiveTier" | "retained" | "bumped">;
/** The tier an ending car rode with: what the integrator's yard gave it on its train, else what the car has already. */
export function rideTier(yardOf: () => ReturnType<typeof readYard>, file: CarFile): Pick<CarFile, "effectiveTier"> {
	const train = endOf(file)?.carrier ?? file.states.find((s) => s.state === "received")?.train;
	if (train === undefined) return {};
	const yard = yardOf(), row = yard.ok ? yard.yard.trains.find((t) => t.app === file.app && t.code === train)?.cars.find((c) => c.head === file.car.head) : undefined;
	return row?.risk ? { effectiveTier: row.risk.tier } : {};
}
export async function receiptWeight(d: BookDeps, lives: Iterable<ReceiptLife>, project: string, integrator: string, slip: SlipFacts, cwd: string, dir: string): Promise<ReceiptWeight> {
	if (!slip.risk || declarationRefusal(slip.risk, slip.head)) return {};
	const config = readAppIntegration(dir, slip.app);
	if (!config.ok || config.sizing?.budget === undefined) return {};
	const declared = slip.risk.split(" ")[0] as Tier;
	const tickets = JSON.stringify([...slip.tickets].sort());
	const previous = [...lives].filter(life => holderOf(life) === integrator && life.file.coordinator === slip.coordinator && life.file.app === slip.app && JSON.stringify([...life.file.car.tickets].sort()) === tickets).sort((a,b) => b.file.states.at(-1)!.at.localeCompare(a.file.states.at(-1)!.at))[0];
	if (!previous) return { effectiveTier: declared };
	const { file } = previous, end = endOf(file), head = file.car.head;
	if (!end || (end.state !== "returned" && end.state !== "dropped")) return { effectiveTier: declared };
	// The train it comes back from, written on the new car: nobody looks an old train up for it (docs/specs/2026-12-23-car-settle.md). A car no train carried is no retake.
	const from = end.carrier ?? file.states.find((s) => s.state === "received")?.train;
	if (!isCode(from)) return { effectiveTier: declared };
	const ordinary = { effectiveTier: bumpedTier(declared), bumped: from };
	if (head === slip.head) return ordinary;
	const tier = rideTier(() => readYard(yardPath(d.stateDir, project)), file).effectiveTier ?? file.effectiveTier ?? file.retained?.tier;
	if (!tier) return ordinary;
	for (const repo of carRepos(dir, slip.app, cwd)) {
		try {
			const diff = await d.git(repo, ["diff", "--raw", "-z", "--no-ext-diff", "--no-relative", "--no-renames", "--ignore-submodules=none", head, slip.head, "--"]);
			if (!testsOnly(diff)) return ordinary;
			const effectiveTier = heavierTier(tier, declared);
			return { effectiveTier, retained: { head, tier: effectiveTier } };
		} catch { /* unavailable comparison never grants the exception */ }
	}
	return ordinary;
}
