import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A rotation's grant (docs/specs/2026-11-30-boss-rotate.md; rotate review round 2, F006): before pi ends the old session, the old main writes `<state>/rotations/<tab key>.json` binding itself, its tab, and the hash of a
// fresh secret nonce, for two minutes. Only the new session learns the nonce (sb's entry in it, which pi had not flushed). The tab channel's owner accepts a claim's `succeeds` only when the grant for the claim's tab
// names that predecessor and the nonce hashes to it, and consumes it; anything it cannot verify is an ordinary claim. No pi imports.

export const GRANT_MS = 2 * 60_000;
interface Grant { v: 1; from: string; tab: string; hash: string; until: number }
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const fileOf = (stateDir: string, tab: string) => join(stateDir, "rotations", `${sha(tab).slice(0, 32)}.json`);

/** Writes the grant for `tab` (one per tab: a newer one replaces it) and returns its nonce. */
export function writeGrant(stateDir: string, g: { from: string; tab: string; now: number }): string {
	const nonce = randomBytes(24).toString("base64url"), file = fileOf(stateDir, g.tab), temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	mkdirSync(join(stateDir, "rotations"), { recursive: true, mode: 0o700 });
	writeFileSync(temp, JSON.stringify({ v: 1, from: g.from, tab: g.tab, hash: sha(nonce), until: g.now + GRANT_MS } satisfies Grant), { mode: 0o600, flag: "wx" });
	renameSync(temp, file);
	return nonce;
}
/** Whether a claim may succeed `succeeds` in `tab` with `nonce`: the grant matches and is in time, and this call consumed it (a second taker finds none). A grant that is out of time is removed. */
export function takeGrant(stateDir: string, c: { succeeds: unknown; nonce?: unknown; tab: string; now: number }): boolean {
	if (typeof c.succeeds !== "string" || typeof c.nonce !== "string" || !c.nonce) return false;
	const file = fileOf(stateDir, c.tab);
	let g: Grant;
	try { g = JSON.parse(readFileSync(file, "utf8")) as Grant; } catch { return false; }
	if (!(c.now < g.until)) return (rmSync(file, { force: true }), false);
	const want = Buffer.from(String(g.hash), "hex"), got = Buffer.from(sha(c.nonce), "hex");
	if (g.v !== 1 || g.tab !== c.tab || g.from !== c.succeeds || want.length !== got.length || !timingSafeEqual(want, got)) return false; // a wrong nonce leaves the grant for the right one
	const taken = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.used`;
	try { renameSync(file, taken); } catch { return false; } // taken by another claim first
	rmSync(taken, { force: true });
	return true;
}
