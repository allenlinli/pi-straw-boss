import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ENTRY, type Rotation, type State } from "./state.ts";

// The new session's side of a rotation (docs/specs/2026-11-30-boss-rotate.md): pi started it in its predecessor's pane (`ctx.newSession`), and sb's `setup` wrote the rotation entry into it before pi flushed
// anything to disk, so only this process wrote it. session.ts asks `rotationOf` at the start; a rotation claims the tab as any session does (its predecessor stepped down before pi's teardown; election.ts refuses it while any main lives) and then takes its first message, once.

export const ROTATE_MESSAGE = "straw-boss-rotate";
/** A rotation entry older than this proves nothing: the new session starts within seconds of its `setup`. */
const CLAIM_MS = 10 * 60_000;

/** The rotation this start continues: a `new` start whose branch carries the entry, naming the session file pi says came before and this pane and tab, written in the last ten minutes. */
export function rotationOf(saved: State["saved"], event: { reason?: string; previousSessionFile?: string }, here: { paneId?: string; tabId?: string } | undefined, now: number): Rotation | undefined {
	const r = saved.rotation;
	if (event.reason !== "new" || !r || typeof r !== "object" || typeof r.prompt !== "string" || typeof r.at !== "number") return undefined;
	return r.file === event.previousSessionFile && r.pane === here?.paneId && r.tab === here?.tabId && Math.abs(now - r.at) < CLAIM_MS ? r : undefined;
}
/** Spends the claim (a /reload of this session is the same main, and asks nothing again) and sends the first message, which starts a turn; `refused` is why sb could not make it the tab's main. */
export function deliverRotation(pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">, s: Pick<State, "saved">, r: Rotation, refused?: string, wake = true): void {
	if (s.saved.rotation === null) return;
	s.saved.rotation = null;
	pi.appendEntry(ENTRY, { rotation: null, ...(r.live && { acceptedRotation: r.transferId }) });
	const status = refused !== undefined ? `sb could not make this session the tab's main. Do not direct work: call boss_promote and verify the role first.` : r.live ? 'Rotation receipts confirmed. Address pending user input before queued work.' : r.transferId ? 'Monitor/loop custody confirmed.' : 'No monitor/loop transfer needed.';
	pi.sendMessage({ customType: ROTATE_MESSAGE, content: `${status}\n${r.prompt}`, display: true }, { triggerTurn: wake });
}
