import { lstatSync } from "node:fs";
import { join } from "node:path";
import { KEEP_MS, readJsonFile } from "../train/board.ts";
import { shortCode } from "../train/spec.ts";

// What the integrators' own ledgers (`<state>/trains/<project>/`) say of an expired train, for the sweeps of the live folder (trainsweep.ts) and of the archive (archivesweep.ts).

// These indexes are written by integrators, not a schema we own. Protect a canonical or legacy short code wherever it appears (including explicit path references or map keys).
// Refuse to infer absence from an unreadable index. Do not interpret free-form stage names as proof that a train ended.
function indexReferences(value: unknown, project: string, code: string) {
	const words = new Set([code, shortCode(code)]), parts = [value];
	let ledger = false, board = false;
	while (parts.length) {
		const part = parts.pop();
		if (typeof part === "string") {
			ledger ||= part.toLowerCase().split(/[^a-z0-9-]+/).some((word) => words.has(word));
			board ||= `/${part.replaceAll("\\", "/")}/`.includes(`/trainboard/${project}/${code}/`);
		} else if (part && typeof part === "object") for (const [key, item] of Object.entries(part)) parts.push(key, item);
	}
	return { ledger, board };
}

export type LedgerIndexes = Map<string, ReturnType<typeof readJsonFile>>;
/** What the integrator's ledger says of an expired train: `keep` while its index names the train's folder or its own ledger file is young, else the ledger file that goes with it, if any. Throws when that cannot be told. */
export function ledgerOf(stateDir: string, t: { project: string; app: string; code: string }, now: number, indexes: LedgerIndexes): "keep" | { drop?: string } {
	const ledgerRoot = join(stateDir, "trains"), project = join(ledgerRoot, t.project);
	const ledgerDir = join(project, t.app), ledger = join(ledgerDir, `${t.code}.json`);
	// Never walk a symlink in an ancestor. A present but unreadable ledger path leaves both parts for a later pass.
	for (const dir of [ledgerRoot, project, ledgerDir]) {
		const stat = lstatSync(dir, { throwIfNoEntry: false });
		if (!stat) break;
		if (!stat.isDirectory()) throw new Error("train ledger path is not a directory");
	}
	const st = lstatSync(ledger, { throwIfNoEntry: false });
	const file = join(project, `${t.app}.json`);
	const index = indexes.get(file) ?? readJsonFile(file, 8 * 1024 * 1024);
	indexes.set(file, index);
	if (!index.ok && index.reason !== "cannot read: ENOENT") throw new Error(`train index: ${index.reason}`);
	if (index.ok && (!index.value || typeof index.value !== "object" || Array.isArray(index.value))) throw new Error("train index is not an object");
	const referenced = index.ok ? indexReferences(index.value, t.project, t.code) : undefined;
	if (referenced?.board) return "keep";
	if (!st?.isFile() || referenced?.ledger) return {};
	return now - st.mtimeMs < KEEP_MS ? "keep" : { drop: ledger }; // an integrator may still be writing a new ledger against an old board
}
