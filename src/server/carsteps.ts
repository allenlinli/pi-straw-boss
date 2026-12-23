import { createHash } from "node:crypto";
import { poolEnabled, postItemOnce, preparePost } from "../pool/store.ts";
import type { CarFile, StateEntry } from "../train/cars.ts";
import { followUp } from "./cartodos.ts";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
/** One item for one landing, however often it is posted. */
export const stepsItemId = (file: CarFile, entry: StateEntry): string => {
	const digest = createHash("sha256").update(`${file.project}/${file.app}/${file.car.head}/${entry.at}`).digest();
	return `p_${[...digest.subarray(0, 10)].map((b) => BASE32[b % 32]).join("")}`;
};
/** What a sender whose list is closed still had to do after its car landed (docs/specs/2026-12-23-car-settle.md) becomes one pool item of the project its integrator works in; false when the pool is off or cannot take it. */
export function postSteps(stateDir: string, checkout: string | undefined, file: CarFile, entry: StateEntry, by: string, now: number): boolean {
	if (!checkout || !poolEnabled(stateDir)) return false;
	const { subject, lines } = followUp(file, entry);
	postItemOnce(stateDir, preparePost({ project: checkout, by, name: "straw boss", now, task: { subject, description: lines.join("\n"), metadata: { cwd: checkout } } }, stepsItemId(file, entry)));
	return true;
}
