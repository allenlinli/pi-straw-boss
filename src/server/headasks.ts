import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fieldsOf } from "../header.ts";
import { headId, type Slot } from "./record.ts";
import { ensureDir, HEAD_KEY, towerDir, writeDurable } from "./towerstore.ts";

// The head tower's asks (docs/specs/2026-11-04-head-tower.md, Forwarding, and the answers): each forward to a workspace tower opens an ask `H<n>` in `head/asks.json`. An ask stays open for 24 hours after its last forward or
// answer, at most 40 are open (opening one more closes the oldest), and the head's gate takes an answer only for an open ask to the workspace its sender is the tower of. The file is the boss's: it survives a close of the head.

/** How long an ask stays open after its last forward or answer, and how many may be open at once. */
export const ASK_OPEN_MS = 24 * 3_600_000;
export const ASK_CAP = 40;
/** Closed and expired asks stay in the file for the brief and the page; the oldest beyond this go. */
const ASK_KEEP = 100;
const FIRST = 120;
/** The most of the head's message, and of the boss's words, an ask keeps whole for the card that unfolds (docs/specs/2026-11-07-head-log-cards.md): the page draws every kept ask of a snapshot, so the text is cut here, not at the page. */
const TEXT_KEEP = 1500;
/** The head has no broadcast tool, so one boss instruction is several `tower_send` calls: asks with one `relay` are one broadcast; asks with none (before the relay existed, the head's own notes) are one when they have the same first line, each within this long of the newest member before it. */
export const GROUP_MS = 60_000;

export interface HeadAnswer { at: number; first: string }
export interface HeadAsk {
	id: string;
	workspace: string;
	label: string;
	/** When it was opened, and when it last saw a forward or an answer (the 24 hours count from there). */
	at: number;
	last: number;
	first: string;
	/** The message the head sent, whole (cut at `TEXT_KEEP`); a file from before it has none, and the page shows `first`. */
	sent?: string;
	/** The boss's own words of the event `relay` names, kept on the first ask of the broadcast only (every ask of one instruction has the same); never the model's text. */
	boss?: string;
	/** The earlier ask (`H<n>`) the head named as the one this correction replaces; the page folds that broadcast under this one. */
	supersedes?: string;
	/** When the tower of the workspace took the message into a run (`read`), and when it first sent something in a turn that message started (`acted`): what the server saw of the tower, whatever the tower answered. */
	read?: number;
	acted?: number;
	/** When the tower's reply to the head was refused at its tool (a `tower_reply` to the head does not pass the head's gate), so the head never got an answer from it. */
	missed?: number;
	/** `boss:<event id>`: the forward was the boss's instruction relayed. */
	relay?: string;
	/** The delivery id of the forward that opened it (docs/specs/2026-11-29-tower-delivery.md, (b)): the same forward again finds this ask and goes under it (MIDRUN4-F002). A parked notice's is its key in the queue (`quietKey`). */
	dlv?: string;
	/**
	 * The tries of that delivery, whichever call made them (MIDRUN6-F002b): how many began and have not ended (`pending`; one a server that went did not end stays counted, since it may have delivered), when one delivered it
	 * (`delivered`), and when one ended with its outcome unknown (`unconfirmed`). A try that failed for certain closes the ask only when none is pending, none delivered, and none was unknown (`endTry`).
	 */
	pending?: number;
	delivered?: number;
	unconfirmed?: number;
	/** The id of the first ask of the broadcast this one belongs to (docs/specs/2026-11-06-head-page-minimal.md); a file from before it has none, and `groupsOf` derives it. */
	group?: string;
	/** Headless runs: the forward was a notice to a workspace nobody was in, so it was parked in that workspace's queue as a quiet event and no run was woken (docs/specs/2026-11-23-f-entry.md §2.5). */
	parked?: number;
	/** The head's cap closed it before its time. */
	closed?: true;
	answers: HeadAnswer[];
}
interface File { next: number; asks: HeadAsk[] }

const fileOf = (slot: Slot) => join(towerDir(slot, HEAD_KEY), "asks.json");
const cut = (text: string | undefined) => { const t = (text ?? "").trim(); return t ? Array.from(t).slice(0, TEXT_KEEP).join("") : undefined; };
const line = (text: string) => Array.from(text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find(Boolean) ?? "").join("").slice(0, FIRST);
const valid = (a: unknown): a is HeadAsk => {
	const v = a as Partial<HeadAsk> | null;
	return typeof v === "object" && v !== null && typeof v.id === "string" && /^H\d+$/.test(v.id) && typeof v.workspace === "string" && typeof v.label === "string" && Number.isFinite(v.at) && Number.isFinite(v.last) && typeof v.first === "string" && Array.isArray(v.answers);
};
/**
 * An ask as the file holds it, with each optional field of the cards kept only when it has its type (a hand-edited or damaged file must not reach the page as a number where text is drawn): text for `group`, `sent`, and `boss`,
 * an `H<n>` for `supersedes`, a finite time for `read` and `acted`. A field of the wrong type is dropped and the ask stays.
 */
function clean(a: HeadAsk): HeadAsk {
	const { group, sent, boss, supersedes, read, acted, missed, closed, dlv, pending, delivered, unconfirmed, ...rest } = a;
	const time = (v: unknown) => typeof v === "number" && Number.isFinite(v);
	return { ...rest, ...(typeof dlv === "string" && /^[0-9a-f]{16}$/.test(dlv) ? { dlv } : {}), ...(Number.isInteger(pending) && pending! > 0 ? { pending } : {}), ...(time(delivered) ? { delivered } : {}), ...(time(unconfirmed) ? { unconfirmed } : {}), ...(typeof group === "string" ? { group } : {}), ...(typeof sent === "string" ? { sent } : {}), ...(typeof boss === "string" ? { boss } : {}), ...(typeof supersedes === "string" && /^H\d+$/.test(supersedes) ? { supersedes } : {}), ...(typeof read === "number" && Number.isFinite(read) ? { read } : {}), ...(typeof acted === "number" && Number.isFinite(acted) ? { acted } : {}), ...(typeof missed === "number" && Number.isFinite(missed) ? { missed } : {}), ...(closed === true ? { closed } : {}) };
}
function load(slot: Slot): File {
	try {
		const f = JSON.parse(readFileSync(fileOf(slot), "utf8")) as Partial<File>;
		const asks = Array.isArray(f.asks) ? f.asks.filter(valid).map(clean) : [];
		return { next: Number.isInteger(f.next) && f.next! >= 1 ? f.next! : 1 + Math.max(0, ...asks.map((a) => Number(a.id.slice(1)))), asks };
	} catch {
		return { next: 1, asks: [] };
	}
}
function save(slot: Slot, file: File): void {
	ensureDir(towerDir(slot, HEAD_KEY));
	writeDurable(fileOf(slot), { next: file.next, asks: file.asks.slice(-ASK_KEEP) });
}
const isOpen = (a: HeadAsk, now: number) => !a.closed && now - a.last < ASK_OPEN_MS;

/**
 * The group of each ask by id, oldest first: the recorded one, else (an ask from before the field) by the broadcast it belongs to. An ask with a `relay` joins the newest earlier ask of the same relay (one boss instruction is one `relay`, however the head tailored its text per tower);
 * an ask without one (a file from before the relay, the head's own notes) joins the newest earlier unrelayed ask with the same first line that is 0 to `GROUP_MS` before it (a prior `at` in the future, from clock skew, is no member); otherwise it is its own group.
 */
export function groupsOf(asks: HeadAsk[]): Map<string, string> {
	const out = new Map<string, string>(), byRelay = new Map<string, string>(), byFirst = new Map<string, { group: string; at: number }>();
	for (const a of asks) {
		const near = byFirst.get(a.first), group = a.group ?? (a.relay ? byRelay.get(a.relay) : near && a.at - near.at >= 0 && a.at - near.at < GROUP_MS ? near.group : undefined) ?? a.id;
		out.set(a.id, group);
		if (a.relay) byRelay.set(a.relay, group);
		else byFirst.set(a.first, { group, at: a.at });
	}
	return out;
}

/**
 * The keys of the head's notice parked in a workspace nobody is in: its copy's in the queue (towerstore.ts `appendQuiet` keeps one copy per key) and its ask's (`dlv`), one made from the other, so the same notice parked again with the same
 * `supersedes` goes under the ask it was parked under, and one with another `supersedes` is another notice, with an ask and a copy of its own (MIDRUN6, MIDRUN7). A notice with none keeps the queue key a server before them gave it.
 */
const hash16 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
export const quietKey = (message: string, supersedes?: string): { queue: string; dlv: string } => ((queue) => ({ queue, dlv: hash16(queue) }))(`quiet:${hash16(message)}${supersedes ? `:${supersedes}` : ""}`);
/** Whether no try is known to have delivered the ask's forward though one may have (its outcome unknown): nothing since shows the tower has it, neither a delivered try, a run that took it, nor an answer (MIDRUN6). */
export const unconfirmedOf = (a: HeadAsk): boolean => a.unconfirmed !== undefined && a.delivered === undefined && a.read === undefined && !a.answers.length;
/** Every ask in the file, oldest first, open or not. */
export const readAsks = (slot: Slot, _now: number): HeadAsk[] => load(slot).asks;
/** The asks that are open now, oldest first. */
export const openAsks = (slot: Slot, now: number): HeadAsk[] => load(slot).asks.filter((a) => isOpen(a, now));

/** Throws for a `supersedes` that is not the id (`H<n>`) of an ask of the file older than the one about to open: the head's forward asks this before it opens a tower for it. */
function refuseSupersedes(file: File, supersedes: string): void {
	if (!(/^H\d+$/.test(supersedes) && Number(supersedes.slice(1)) < file.next && file.asks.some((a) => a.id === supersedes))) throw new Error(`supersedes has to be the id (H12) of an earlier ask you sent; ${JSON.stringify(supersedes)} is not one`);
}
export const checkSupersedes = (slot: Slot, supersedes: string): void => refuseSupersedes(load(slot), supersedes);

/**
 * Opens an ask for a forward; the 41st open ask closes the oldest open one. `first` is the message: its first line and the whole of it (`sent`) are kept. `boss` is the boss's words (the first ask of a relayed broadcast keeps them),
 * `supersedes` the earlier ask this one corrects: it has to be an `H<n>` of the file and older than this ask, or the call throws and opens nothing. `dlv`: the forward's delivery id; an open ask of the workspace opened under it is
 * the same forward tried again, and is answered (`again`) instead of a new one (MIDRUN4-F002). `attempt`: a try of the delivery begins, counted on the ask in the same write (`pending`), and `endTry` ends it (MIDRUN6-F002b).
 */
export function openAsk(slot: Slot, now: number, d: { workspace: string; label: string; first: string; relay?: string; boss?: string; supersedes?: string; dlv?: string; attempt?: true }): HeadAsk & { again?: true } {
	const file = load(slot), id = `H${file.next}`, had = d.dlv ? file.asks.find((a) => a.dlv === d.dlv && a.workspace === d.workspace && isOpen(a, now)) : undefined;
	if (had) {
		if (d.attempt) (had.pending = (had.pending ?? 0) + 1), save(slot, file);
		return { ...had, again: true };
	}
	if (d.supersedes !== undefined) refuseSupersedes(file, d.supersedes);
	const sent = cut(d.first), ask: HeadAsk = { id, workspace: d.workspace, label: d.label, at: now, last: now, first: line(d.first), ...(sent ? { sent } : {}), ...(d.relay ? { relay: d.relay } : {}), ...(d.supersedes ? { supersedes: d.supersedes } : {}), ...(d.dlv ? { dlv: d.dlv } : {}), ...(d.attempt ? { pending: 1 } : {}), answers: [] };
	ask.group = groupsOf([...file.asks, ask]).get(id)!;
	const boss = ask.group === id ? cut(d.boss) : undefined;
	if (boss) ask.boss = boss;
	file.next++;
	file.asks.push(ask);
	const open = file.asks.filter((a) => isOpen(a, now));
	for (const old of open.slice(0, Math.max(0, open.length - ASK_CAP))) old.closed = true;
	save(slot, file);
	return ask;
}
/** Records an answer on an open ask of `workspace`; undefined when there is no such open ask (another workspace's, expired, closed, or unknown). */
export function answerAsk(slot: Slot, now: number, d: { id: string; workspace: string; text: string }): HeadAsk | undefined {
	const file = load(slot), ask = file.asks.find((a) => a.id === d.id);
	if (!ask || ask.workspace !== d.workspace || !isOpen(ask, now)) return undefined;
	ask.answers.push({ at: now, first: line(d.text) });
	ask.last = now;
	save(slot, file);
	return ask;
}
/**
 * Records what the server saw the tower of `workspace` do with the ask: it `read` it (a run took the message) or `acted` (it sent something in the turn the message started; acting is reading). The ask's 24 hours do not move.
 * False for an ask that is not there or is another workspace's.
 */
export function noteAsk(slot: Slot, now: number, d: { id: string; workspace: string; what: "read" | "acted" | "missed" }): boolean {
	const file = load(slot), ask = file.asks.find((a) => a.id === d.id);
	if (!ask || ask.workspace !== d.workspace) return false;
	if (ask.read !== undefined && (d.what === "read" || (ask.acted !== undefined && (d.what === "acted" || ask.missed !== undefined)))) return true;
	ask.read ??= now;
	if (d.what !== "read") ask.acted ??= now;
	if (d.what === "missed") ask.missed ??= now;
	save(slot, file);
	return true;
}
/**
 * What a workspace tower did with an event in its queue, noted on the head's ask the event carries: only an event the head identity sent (`from`), whose header names an `ask=H<n>` of this workspace, counts; the header of anyone else's
 * message is its sender's own word. Nothing happens for any other event, and nothing throws: a note must not break the run it is about.
 */
export function noteEvent(slot: Slot, now: number, workspace: string, event: { from?: { id: string }; text: string } | undefined, what: "read" | "acted"): void {
	try {
		const id = event?.from?.id === headId(slot) ? fieldsOf(event.text)?.ask : undefined;
		if (id && /^H\d+$/.test(id)) noteAsk(slot, now, { id, workspace, what });
	} catch { /* the ask is a convenience of the page */ }
}
/** The tools of a tower run that count as acting on the head's message: it sent something, or handed the order to a main. Others (listing, memory, reading the board) are not acts. */
const ACTS = new Set(["tower_send", "tower_reply", "boss_open_main"]);
export const isAct = (name: string): boolean => ACTS.has(name);
/**
 * What a workspace tower's run did with its tool in the turn an event of the head started (`event`, the event that started the turn): any send, a reply, or an order handed to a main that succeeded is `acted`. An answer to the head is
 * never recorded here: `tower_send {head: true, inReplyTo}` reaches the head's own intake, which records it, and a `tower_reply` to the head is refused by the head's gate, so it is `acted` with `missed` (the head got nothing). A call with
 * no result (it failed) records nothing. Nothing throws: a note must not break the call it is about.
 */
export function noteToolCall(slot: Slot, now: number, workspace: string, event: { from?: { id: string }; text: string } | undefined, call: { name: string; args: Record<string, unknown>; details?: unknown }): void {
	try {
		if (!isAct(call.name) || call.details === undefined) return;
		const to = call.details as { to?: unknown; towerId?: unknown }, toHead = call.name === "tower_reply" && (to.to === headId(slot) || to.towerId === headId(slot));
		const id = event?.from?.id === headId(slot) ? fieldsOf(event.text)?.ask : undefined;
		if (!id || !/^H\d+$/.test(id)) return;
		noteAsk(slot, now, { id, workspace, what: toHead ? "missed" : "acted" });
	} catch { /* the ask is a convenience of the page */ }
}
/**
 * A try of the delivery an ask was opened for ended (MIDRUN6-F002b): `sent` (it delivered), `unknown` (it may have), or `failed` (it cannot have). The ask closes only when the delivery failed as a whole: this try failed for certain, no
 * other try is pending, and none delivered or was unknown, so an ask a parallel try delivered, or one that may still be delivered, stays open. Returns whether it closed it.
 */
export function endTry(slot: Slot, now: number, id: string, outcome: "sent" | "unknown" | "failed"): boolean {
	const file = load(slot), ask = file.asks.find((a) => a.id === id);
	if (!ask) return false;
	const pending = Math.max(0, (ask.pending ?? 0) - 1);
	if (pending) ask.pending = pending;
	else delete ask.pending;
	if (outcome === "sent") ask.delivered ??= now;
	if (outcome === "unknown") ask.unconfirmed ??= now;
	const closes = outcome === "failed" && !pending && ask.delivered === undefined && ask.unconfirmed === undefined;
	if (closes) ask.closed = true;
	save(slot, file);
	return closes;
}
/**
 * The tries a server before this one left under way (`pending`: it went before their outcome came back) end as unknown, each having perhaps delivered, so their asks are marked unconfirmed until something shows the tower has
 * them (`unconfirmedOf`), and a try that fails for certain later does not close them (MIDRUN7). The towers' start calls it before any run of this server can try a forward. Returns the asks it ended tries of.
 */
export function endLeftTries(slot: Slot, now: number): string[] {
	const file = load(slot), left = file.asks.filter((a) => a.pending);
	for (const a of left) (delete a.pending, (a.unconfirmed ??= now));
	if (left.length) save(slot, file);
	return left.map((a) => a.id);
}
/** Marks an ask parked (see `parked`): its copy was written now, so its 24 hours count from now, as the copy's do (MIDRUN7). */
export function parkAsk(slot: Slot, now: number, id: string): void {
	const file = load(slot), ask = file.asks.find((a) => a.id === id);
	if (!ask) return;
	ask.parked = ask.last = now;
	save(slot, file);
}
/** Closes an ask. */
export function closeAsk(slot: Slot, id: string): void {
	const file = load(slot), ask = file.asks.find((a) => a.id === id);
	if (!ask) return;
	ask.closed = true;
	save(slot, file);
}
/** Whether `id` is an open ask to `workspace`. */
export const asked = (slot: Slot, now: number, workspace: string, id: string): boolean => openAsks(slot, now).some((a) => a.id === id && a.workspace === workspace);
