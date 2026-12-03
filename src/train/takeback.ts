import { openingFacts } from "./opening.ts";

/** A train's open as the opener's ledger keeps it (opener.ts `LedgerRow`): its outcome, the session it started and the integrator it was opened for, and the base and car heads of its manifest (rows written before 0.135.1 have none). */
export interface KeptOpen { outcome: string; opened?: { main: string; sender: string; train?: { project: string; code: string } }; manifest?: { base?: string; heads: string[] } }
/** A pane that carries a train's `sb_train` token, and the session the broker places in it (none when no live pi is there). */
export interface TrainHolder { tab: string; pane: string; session?: string }

/**
 * A reopen of a live train's code that the opener takes back instead of refusing ("a code is used once"): after an sb server restart the server holds no train's open, and the integrator asks the tower to open the train again. It is the same train when the
 * ledger (on disk, read as the repeated open reads it) holds this code's open for this integrator, the manifest names the same base and the same cars as that open did, and the session that open started still runs in a pane that carries the code's
 * token: a pane token alone proves no train. The answer is that session and its pane, which the opener answers as a repeated open: no tab opens, and the server notes the train again (no remote is read, so the train cannot land). Otherwise why not.
 */
export function takeBack(rows: readonly KeptOpen[], train: { project: string; code: string }, request: string, sender: string, holders: readonly TrainHolder[]): { main: string; tab: string; pane: string } | { why: string } {
	const row = rows.filter((r) => r.outcome === "opened" && r.opened?.train?.project === train.project && r.opened.train.code === train.code).at(-1);
	if (!row?.opened) return { why: `this tower's opener keeps no open of train ${train.code} from the last 24 h, so nothing says which session is that train` };
	if (row.opened.sender !== sender) return { why: `it was opened for integrator ${row.opened.sender}, not ${sender}` };
	const kept = row.manifest, now = openingFacts(request), sorted = (a: readonly string[]) => JSON.stringify([...a].sort());
	if (!kept || !Array.isArray(kept.heads)) return { why: "its open was recorded before sb kept the manifest it opened on, so only the same request word for word is answered as that open" };
	const cars = (n: number) => `${n} car${n === 1 ? "" : "s"}`;
	if (kept.base !== now.base || sorted(kept.heads) !== sorted(now.heads)) return { why: `this manifest names ${now.base ? `base ${now.base}` : "no base"} and ${cars(now.heads.length)}, not the ${kept.base ? `base ${kept.base}` : "no base"} and the ${cars(kept.heads.length)} it opened on; a train runs on the manifest it opened with` };
	const main = row.opened.main, at = holders.find((h) => h.session === main);
	if (!at) return { why: `its session ${main} does not run in a pane that carries its train token (a train whose pi ended is revived with boss_revive_main, or ended with \`train end\`)` };
	return { main, tab: at.tab, pane: at.pane };
}
