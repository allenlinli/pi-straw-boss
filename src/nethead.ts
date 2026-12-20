import { headTowerOf, type Pane, type Session, type Workspace } from "./herdr.ts";
import { HEAD_KEY } from "./headkey.ts";
import { type Mark, towerActivity } from "./coordination/domain/marks.ts";
import { sessionMark } from "./netdata.ts";
import type { Ref, TowerView } from "./net.ts";
import type { HeadAskRow, HeadUnit, TowerService } from "./contracts/snapshot.ts";
export type { HeadAskRow, HeadUnit } from "./contracts/snapshot.ts";

// The head tower in the net snapshot (docs/specs/2026-11-04-head-tower.md, The GUI channel): the head unit the page draws, and the registry entry that makes the session key `sb-head` findable before the head exists.

/** One chapter of the head's conversation (server/headchapters.ts): its pi session file and why it began. */
export interface HeadChapter { n: number; file: string; from: string; to?: string; why: string }
/** What the net needs of the server to show the head: its key (the identity), its asks and chapters, the time of its newest assistant text in a conversation file, and that text's first line. */
export interface HeadSeam { key: string; asks(): HeadAskRow[]; chapters(): HeadChapter[]; said(file: string | undefined): number | undefined; line(file: string | undefined): string | undefined }

const towerFacts = (service?: TowerService) => service && ({ running: !!service.run, conversationIdle: !!service.conversation?.idle, closing: !!service.conversation?.closing });
export const serviceMark = (service: TowerService | undefined, towerMark: Mark): Mark => towerActivity("workspace", towerMark, towerFacts(service));
interface Input {
	all: Workspace[];
	sessions: Session[];
	ps: Pane[];
	services?(workspace: string): TowerView | undefined;
	seam: HeadSeam;
	/** The file as the registry may keep it (a .jsonl really under pi's sessions folder), or undefined. */
	readable(file?: string): string | undefined;
	keep(ref: Ref): string;
}
/**
 * The head unit and its registry entry. The head workspace is known by its `sb_head` token; its service view is the tower service's, taken by the workspace id. The newest chapter's file is the unit's comms (the one
 * conversation across runs), else the service's own file; the older chapters are kept on the entry for the history to chain through. Without a head workspace the entry has no file and no pane.
 */
export function headUnit({ all, sessions, ps, services, seam, readable, keep }: Input): { head: HeadUnit } {
	const workspace = headTowerOf(all), me = sessions.find((s) => s.id === seam.key), pane = ps.find((p) => p.pane_id === me?.herdrLocation?.paneId);
	const view = workspace ? services?.(workspace.workspace_id) : undefined, { queue, file: runFile, allyFiles: _a, eventFiles: _e, eventReader: _reader, ...rest } = view ?? ({} as Partial<TowerView>);
	const chapters = seam.chapters().flatMap((c) => { const file = readable(c.file); return file ? [{ ...c, file }] : []; });
	const file = chapters.at(-1)?.file ?? (view ? readable(runFile) : undefined), name = me?.name ?? "head tower";
	keep({ key: seam.key, base: workspace?.workspace_id ?? HEAD_KEY, name, role: "head", file, pane: pane?.pane_id, chapters });
	const service = view ? (rest as TowerService) : undefined, said = seam.said(file), line = seam.line(file);
	return { head: { key: seam.key, name, mark: towerActivity("head", me ? sessionMark(me, pane) : "unknown", towerFacts(service)), state: service?.state ?? "absent", ...(service ? { service: { ...service, allyRuns: [] } } : {}), ...(queue?.length ? { queued: queue } : {}), asks: seam.asks(), ...(said !== undefined ? { said } : {}), ...(line ? { line } : {}) } };
}
