import type { BossWait, MemoryProposal, TowerService } from "../src/contracts/snapshot.ts";
import type { Mark } from "../src/netdata.ts";

/** A question outranks a local conversation. An ally run is never standing by. */
export function towerStatus(s: TowerService | undefined, mark: Mark) {
	if (!s) return { mark };
	if (s.state === "running") return s.run?.kind === "ally" ? { ally: s } : s.conversation && mark !== "waiting" ? { conversation: s.conversation } : { mark };
	if (s.state === "standing") return mark !== "idle" ? { mark } : s.allyRuns.length ? { ally: s } : "standing";
	return s.state;
}
export function lastOutcome(s?: TowerService) {
	const outcome = s?.run ? undefined : s?.lastRun?.outcome;
	return outcome === "crashed" || outcome === "timeout" || outcome === "quit" ? outcome : undefined;
}
export type Act = "retry" | "deliver" | "drop" | "answer" | "dismiss" | "confirm" | "reject";
export interface TowerRow<T> { id: string; level: "info" | "warning" | "error"; text: T; event?: string; proposal?: string; rev?: number; wait?: string; entry?: BossWait; actions: Act[] }
export type Subject = "held" | "standing" | { notice: TowerService["notices"][number] } | { wait: BossWait } | { proposal: MemoryProposal } | { problem: string } | { parked: TowerService["parked"][number] };
/** Parked events replace their notices. Wait rows outlive alerts; proposal actions target the revision on this snapshot. */
export function towerRows(s?: TowerService): TowerRow<Subject>[] {
	const rows: TowerRow<Subject>[] = [], memory = s?.memory;
	if (s?.state === "held") rows.push({ id: "held", level: "error", text: "held", actions: ["retry"] });
	else if (s?.state === "standing" && s.paneRetry) rows.push({ id: "pane-retry", level: "warning", text: "standing", actions: ["retry"] });
	for (const notice of s?.notices ?? []) if (!notice.id.startsWith("parked-")) rows.push({ id: notice.id, level: notice.level, text: { notice }, actions: [] });
	for (const wait of memory?.bossWaits ?? []) if (!wait.state) rows.push({ id: `wait-${wait.id}`, level: "warning", text: { wait }, wait: wait.id, entry: wait, actions: ["answer", "dismiss"] });
	if (memory) for (const proposal of memory.proposals ?? []) rows.push({ id: `proposal-${proposal.id}`, level: "warning", text: { proposal }, proposal: proposal.id, rev: memory.rev, actions: ["confirm", "reject"] });
	if (memory?.problem) rows.push({ id: "memory-unreadable", level: "warning", text: { problem: memory.problem }, actions: [] });
	for (const parked of s?.parked ?? []) rows.push({ id: `parked-${parked.id}`, level: "warning", text: { parked }, event: parked.id, actions: ["deliver", "drop"] });
	return rows;
}
