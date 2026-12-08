import { onAttentionChange } from "../attention/change.ts";
import type { Hub } from "../dialogs.ts";
import { HEAD_KEY } from "../headkey.ts";
import type { Session } from "../herdr.ts";
import type { LinkService } from "../link/service.ts";
import { readTowerRuns } from "./towerruns.ts";
import { openBossWait } from "./askmirror.ts";
import { type Attention, writeAttention } from "./attentionfile.ts";
import { headId, type Slot, towerId } from "./record.ts";
import { lapsed, loadMemoryLater, memorySummary, sweep } from "./towermemory.ts";
import type { Towers } from "./towertypes.ts";

// Only a witnessed open decision is positive. A negative needs every source, including the membership
// of the hub in this broker epoch. No page, event replay, Herdr CLI, or net-wide GUI rebuild is needed.
type Reading = boolean | undefined;
const combine = (read: Reading[]): Reading => read.includes(true) ? true : read.every(r => r === false) ? false : undefined;
const safe = async (read: () => Reading | Promise<Reading>): Promise<Reading> => { try { return await read(); } catch { return undefined; } };
interface Sources {
	slot: Slot; now(): number;
	towers(): ReturnType<Towers["waitWorkspaces"]> | undefined; hub(): Pick<Hub, "attention"> | undefined; sessions(): Promise<Session[]>;
	runDialog(): boolean | undefined; linkDialog(): boolean | undefined;
}
export async function attentionOf(d: Sources): Promise<Attention> {
	const towers = d.towers(), workspaces = towers?.keys ?? [], at = d.now();
	const read = await Promise.all([
		safe(async () => {
			const waits = await Promise.all(workspaces.map(ws => safe(async () => {
				const { memory, problem } = await loadMemoryLater(d.slot, ws);
				if (problem) return undefined;
				sweep(memory, at);
				memory.entries = memory.entries.filter(e => e.state === "open" && !(e.parked && lapsed(e, at)));
				return memorySummary(memory, ws === HEAD_KEY ? at : undefined).bossWaits.some(openBossWait);
			})));
			return combine([...waits, towers?.complete ? false : undefined]);
		}),
		safe(async () => {
			const hub = d.hub();
			if (!hub) return undefined;
			// The server's tower identities may have panes but run no pi bridge of their own.
			const ids = new Set([headId(d.slot), ...workspaces.map(ws => towerId(d.slot, ws))]);
			return hub.attention((await d.sessions()).filter(s => !ids.has(s.id)));
		}),
		safe(d.runDialog), safe(d.linkDialog),
	]);
	const any = combine(read);
	return any === true ? "active" : any === false ? "clear" : "unknown";
}

export function serverAttention(d: Pick<Sources, "slot" | "now" | "sessions" | "hub"> & {
	ready(): boolean; towers(): Towers | undefined; link(): LinkService | undefined; failed(): void;
}) {
	return startAttention(d.slot.stateDir, d.now, () => {
		if (!d.ready()) return Promise.resolve("unknown");
		const towers = d.towers();
		return attentionOf({ ...d, towers: () => towers?.waitWorkspaces(),
			linkDialog: () => {
				const link = d.link();
				if (!link || link.policyMode() === "refused" || readTowerRuns(d.slot.stateDir).problem) return undefined;
				return link.holder?.attention();
			},
			runDialog: () => towers?.runs.kids()?.dialogs().some(d => d.approval || ["confirm", "select", "input"].includes(d.method)) ?? false,
		});
	}, d.failed);
}

/** A single writer. Source reads can finish after stop but cannot overwrite its unknown. A stalled
 * read cannot extend the lifetime of an earlier verdict: each heartbeat then publishes unknown. */
export function startAttention(dir: string, now: () => number, read: () => Promise<Attention>, failed: () => void) {
	let stopped = false, pending: Promise<void> | undefined, writes = Promise.resolve(), last: { state: Attention; at: number } | undefined;
	const publish = (state: Attention, at: number, force = false) => {
		writes = writes.then(async () => {
			if (!force && (stopped || (last?.state === state && at >= last.at && at - last.at < 30_000))) return;
			await writeAttention(dir, state, at);
			last = { state, at };
		}).catch(failed);
		return writes;
	};
	const tick = () => {
		if (stopped) return;
		if (pending) { if (!last || now() - last.at >= 30_000) void publish("unknown", now()); return pending; }
		const at = now();
		pending = Promise.resolve().then(read).catch(() => "unknown" as const).then(state => {
			if (!stopped) return publish(now() - at < 30_000 && now() >= at ? state : "unknown", at);
		}).finally(() => { pending = undefined; });
		return pending;
	};
	let soon: ReturnType<typeof setTimeout> | undefined;
	const changed = () => {
		if (!soon && !stopped) soon = setTimeout(() => { soon = undefined; if (pending) void pending.then(changed); else void tick(); }, 250).unref();
	};
	const initial = publish("unknown", now(), true), timer = setInterval(tick, 5_000).unref(), off = onAttentionChange(dir, changed);
	return { initial, tick, changed, stop: () => { stopped = true; clearTimeout(soon); clearInterval(timer); off(); return publish("unknown", now(), true); } };
}
