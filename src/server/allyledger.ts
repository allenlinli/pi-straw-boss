import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Log } from "./log.ts";
import type { Slot } from "./record.ts";
import { THREAD_MAX_AGE_MS } from "../link/store.ts";
import type { AllyItem, AllyPort, ThreadRow } from "./runtypes.ts";
import { ensureDir, safe, towerDir, writeDurable } from "./towerstore.ts";

// The delivery ledger of the link inbox's messages (docs/specs/2026-11-29-tower-delivery.md, (a) Ally messages, and (c) the trust gate). The holder's inbox is not the server's to write, so each message a run was handed has a row of its own,
// `tower/<ws>/deliveries/<id>.json`, written by rename before what it says takes effect: `offered` to a run (with the team and the level its sender stood at), `returned` (with how often), or `settled` (the holder is told after the row
// says so). A settled row stays until the holder no longer lists the message, so no run is given it meanwhile. `deliverable` is the one gate for a message's content: every read of it for a run passes it.
// The inbox reaches the server sealed (`sealInbox`): a module that holds it hands it on and cannot read it. Only this module opens it, in `items`, `listed`, and `thread`, each behind the gate (MIDRUN5, structure).

/** The link inbox and a device's thread as the holder lists them, unfiltered: allyport.ts makes them from the holder, and seals them at once. */
export interface RawInbox { waiting(identity: string): AllyItem[]; thread(device: string): ThreadRow[] }
/** What a reader of the ledger's `items` picks a message by: which it is and whose, nothing it says. */
export type Picked = Pick<AllyItem, "id" | "device">;
/** A raw inbox, sealed: nothing on it can be read or called. */
export interface AllyInbox { readonly sealed: "ally inbox" }
const unsealed = new WeakMap<AllyInbox, RawInbox>(), NONE: RawInbox = { waiting: () => [], thread: () => [] };
const unseal = (inbox: AllyInbox | undefined): RawInbox => (inbox && unsealed.get(inbox)) ?? NONE;
export const sealInbox = (raw: RawInbox): AllyInbox => ((box) => (unsealed.set(box, raw), box))(Object.freeze({ sealed: "ally inbox" as const }));
/** A sealed inbox with more messages beside the holder's, oldest first (towers.ts: the answers local sessions gave to what a device's runs asked), sealed again. */
export const joinInbox = (inbox: AllyInbox, more: (identity: string) => AllyItem[]): AllyInbox => sealInbox({ waiting: (identity) => [...unseal(inbox).waiting(identity), ...more(identity)].sort((a, b) => a.at - b.at), thread: (device) => unseal(inbox).thread(device) });

const LEVELS = ["reply", "forward", "dispatch"], SETTLED_MS = 10 * 60_000;
/** The lower of two trust levels (an unknown one counts as `reply`). */
export const lower = (a: string, b: string) => LEVELS[Math.min(Math.max(LEVELS.indexOf(a), 0), Math.max(LEVELS.indexOf(b), 0))]!;
export interface DeliveryRow { id: string; state: "offered" | "returned" | "settled"; run?: string; device?: string; team: string; level: string; returns: number; at: string; dropped?: true }

const dirOf = (slot: Slot, ws: string) => join(towerDir(slot, ws), "deliveries");
const fileOf = (slot: Slot, ws: string, id: string) => join(dirOf(slot, ws), `${safe(id)}.json`);
export function readDelivery(slot: Slot, ws: string, id: string): DeliveryRow | undefined {
	try {
		const row = JSON.parse(readFileSync(fileOf(slot, ws, id), "utf8")) as DeliveryRow;
		return row && row.id === id && typeof row.state === "string" ? row : undefined;
	} catch { return undefined; }
}
export function listDeliveries(slot: Slot, ws: string): DeliveryRow[] {
	let names: string[] = [];
	try { names = readdirSync(dirOf(slot, ws)).filter((n) => n.endsWith(".json")); } catch { return []; }
	return names.flatMap((n) => { try { const row = JSON.parse(readFileSync(join(dirOf(slot, ws), n), "utf8")) as DeliveryRow; return row && typeof row.id === "string" ? [row] : []; } catch { return []; } });
}
export function writeDelivery(slot: Slot, ws: string, row: DeliveryRow): void {
	ensureDir(dirOf(slot, ws));
	writeDurable(fileOf(slot, ws, row.id), row);
}

export interface AllyLedgerDeps { slot: Slot; ally?: AllyPort; now: () => number; log: Log; error(code: string, text: string): void }
export function createAllyLedger(d: AllyLedgerDeps) {
	const { slot, now } = d, iso = () => new Date(now()).toISOString(), raw = () => unseal(d.ally?.inbox);
	/** The hand-backs under way: a look at the inbox while one waits on the holder does not ask it again. */
	const asking = new Set<string>();
	/** Whether a message's sender would now reach a run at a lower trust than `row` was handed over under: it left that team, fell below that level, or the holder cannot tell. */
	const lowered = (device: string | undefined, row: Pick<DeliveryRow, "team" | "level">) => {
		const current = device && d.ally?.known?.(row.team) !== false ? d.ally?.standing(device, row.team) : undefined;
		return !current || lower(row.level, current.level) !== row.level;
	};
	/** The message leaves the inbox: the row says `settled` first, then the holder is told (a restart tells it again, `sweep`). */
	const handBack = async (ws: string, identity: string, id: string, base: Partial<DeliveryRow> = {}, dropped = false): Promise<void> => {
		const was = readDelivery(slot, ws, id);
		writeDelivery(slot, ws, { team: "", level: "reply", returns: 0, ...was, ...base, id, state: "settled", at: iso(), run: undefined, ...(dropped ? { dropped: true as const } : {}) });
		if (asking.has(id)) return;
		asking.add(id);
		try { await d.ally?.taken(id, identity); } finally { asking.delete(id); }
	};
	/** A row that keeps the message from a run: settled (and still listed), or offered to a run other than `run` (a live one, or one an ended run holds for a call under way). */
	const kept = (ws: string, id: string, run?: string) => ((row) => row?.state === "settled" || (row?.state === "offered" && row.run !== run))(readDelivery(slot, ws, id));
	/**
	 * The trust gate (c): a message a run was handed before, under a team and level its sender no longer stands at, is dropped here, wherever its content would leave the server next. One the run itself holds (`run`) is its own: the
	 * watch ends a run whose sender left or lost dispatch, and the run's hooks hold it to the lower level.
	 */
	const deliverable = (ws: string, identity: string, item: Pick<AllyItem, "id" | "device">, run?: string): boolean => {
		const row = readDelivery(slot, ws, item.id);
		if (!row || (row.state === "offered" && row.run === run)) return true;
		if (row.state === "settled" || row.state === "offered") return false;
		if (!lowered(item.device, row)) return true;
		void handBack(ws, identity, item.id, {}, true).then(() => d.log.line("ally-dropped", { workspace: ws, device: item.device, why: "below the level it was handed over under", n: 1 }), (cause: Error) => d.error("ally-drop", `${item.id}: ${cause.message}`));
		return false;
	};
	/**
	 * The device's thread rows run `run` may be shown (c): every row this computer sent, and a row of the device unless the gate dropped its message (a settled row with `dropped`) or would drop it now (handed over under a level
	 * its sender fell below, or offered to another run). A message settled by a run is history and stays; one never handed over has no row and passes, as it does the gate. Reading changes nothing: the poll and the brief's items drop.
	 */
	const visible = (ws: string, device: string, rows: ThreadRow[], run?: string): ThreadRow[] => rows.filter((m) => {
		if (m.dir !== "in") return true;
		const row = readDelivery(slot, ws, m.id);
		if (!row) return true;
		if (row.state === "settled") return !row.dropped;
		return (row.state !== "offered" || row.run === run) && !lowered(device, row);
	});
	/** The messages that may reach run `run` (or a run about to begin): not kept from it, and through the gate. */
	const admit = (ws: string, identity: string, items: AllyItem[], run?: string) => items.filter((i) => !kept(ws, i.id, run) && deliverable(ws, identity, i, run));
	return {
		lowered, handBack, kept, deliverable, visible, admit,
		/**
		 * The reads of the sealed inbox, each behind the gate: the messages for `identity` that `pick` names and run `run` may be given (`admit`), `pick` handed each one's id and device alone, so nothing it says leaves before the gate
		 * decided (MIDRUN6); the ids it lists, no text; the device's thread as `run` may see it (`visible`).
		 */
		items: (ws: string, identity: string, pick: (i: Picked) => boolean, run?: string) => admit(ws, identity, raw().waiting(identity).filter((i) => pick({ id: i.id, device: i.device })), run),
		listed: (identity: string): string[] => raw().waiting(identity).map((x) => x.id),
		thread: (ws: string, device: string, run?: string) => visible(ws, device, raw().thread(device), run),
		/** The run took the message into its session: the row says so, with the level its sender stands at now, before the run is told. */
		offered: (ws: string, id: string, o: { run: string; device?: string; team: string; level: string }) => writeDelivery(slot, ws, { returns: readDelivery(slot, ws, id)?.returns ?? 0, ...o, id, state: "offered", at: iso() }),
		/** The run ended without settling it: back for the device's next run, `count`ed toward the two returns that drop it, its team and level kept. Returns how often it came back. */
		returned: (ws: string, id: string, count: boolean): number => {
			const was = readDelivery(slot, ws, id), returns = (was?.returns ?? 0) + (count ? 1 : 0);
			writeDelivery(slot, ws, { team: "", level: "reply", ...was, id, state: "returned", returns, at: iso(), run: undefined });
			return returns;
		},
		/**
		 * The look at the inbox: a settled row whose message is still listed is told again (one that failed, or a restart's). A row whose message the holder no longer lists goes once it is old enough that a listing that came back
		 * empty for a moment cannot have hidden it: a row a run settled after `SETTLED_MS` (the holder drops its inbox file under a lock, A6). Any other (dropped, returned, offered) stays as long as the device's thread may still
		 * show the message (`THREAD_MAX_AGE_MS`), so the thread's gate (`visible`) still knows it was dropped or handed over under a level.
		 */
		sweep: (ws: string, identity: string) => {
			const listed = new Set(raw().waiting(identity).map((x) => x.id));
			for (const row of listDeliveries(slot, ws)) {
				if (!listed.has(row.id)) {
					if (now() - (Date.parse(row.at) || 0) > (row.state === "settled" && !row.dropped ? SETTLED_MS : THREAD_MAX_AGE_MS)) try { rmSync(fileOf(slot, ws, row.id), { force: true }); } catch { /* the next look */ }
					continue;
				}
				if (row.state === "settled" && !asking.has(row.id)) void handBack(ws, identity, row.id).then(() => d.log.line("ally-reconciled", { workspace: ws, id: row.id }), (cause: Error) => d.error("ally-reconcile", `${row.id}: ${cause.message}`));
			}
		},
		/** A server that starts: a row offered to a run that is not live now is settled if that run's record says so, else returned (the run's calls died with the last server). */
		recover: (ws: string, identity: string, live: ReadonlySet<string>, settled: (run: string, id: string) => boolean) => {
			for (const row of listDeliveries(slot, ws)) {
				if (row.state !== "offered" || (row.run && live.has(row.run))) continue;
				if (row.run && settled(row.run, row.id)) void handBack(ws, identity, row.id).catch((cause: Error) => d.error("ally-reconcile", `${row.id}: ${cause.message}`));
				else writeDelivery(slot, ws, { ...row, state: "returned", returns: row.returns + 1, at: iso(), run: undefined });
			}
		},
	};
}
export type AllyLedger = ReturnType<typeof createAllyLedger>;
