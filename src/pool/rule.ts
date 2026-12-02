// The work pool's rules (docs/specs/2026-12-02-todo-pool.md §2, §4, §6): an item's shape, which item may be claimed and by whom, which main is idle and so offered work, and what the state of a claim's
// holder makes of the claim. Pure: no IO, so the session, the server and the CLI share it (tests/pure-imports.test.ts).

const MIN = 60_000, HOUR = 60 * MIN;
/** A claim not imported is reminded after 10 minutes and returned after 30 (§4, the lease). */
export const CLAIM_REMIND_MS = 10 * MIN, CLAIM_IMPORT_MS = 30 * MIN;
/** A dead holder's claim waits this long for the tower's revive (§4), then returns. */
export const DEAD_HOLD_MS = 30 * MIN;
/** A closed-out holder's claim waits this long for a reopen or an adopt (the straggler spec's 24 h). */
export const CLOSEOUT_HOLD_MS = 24 * HOUR;
/** A directed item is its main's alone this long by default; one offer per item and main per 30 minutes; a pool wait is raised after 15 minutes, once per 2 hours. */
export const FOR_MS = 15 * MIN, OFFER_EVERY_MS = 30 * MIN, WAITS_AFTER_MS = 15 * MIN, WAITS_EVERY_MS = 2 * HOUR;
/** A standing item's cadence bounds, and the hold after three returns in a row. */
export const EVERY_MIN_MS = 5 * MIN, EVERY_MAX_MS = 7 * 24 * HOUR, RETURN_HOLD_MS = 2 * HOUR, RETURNS_HELD = 3;
/** A script's claim lasts this long unless renewed. */
export const SCRIPT_LEASE_MS = 2 * HOUR;
/** An item's history keeps this many transitions. */
export const HISTORY = 20;

type Json = Record<string, unknown>;
export interface Evidence { command: string; sha?: string; result: "pass" | "fail"; at: string; ref?: string }
/** A pi-todo-ledger task without `id`, `status`, `blockedBy`, `origin` and `moved`: every other field passes through as it is (§2). */
export interface PoolTask { uid?: string; subject: string; description?: string; activeForm?: string; anchor?: string; points?: number; owner?: string; graph?: string; metadata?: Json; evidence?: Evidence[]; [key: string]: unknown }
export interface Claim { n: number; by: string; at: number; /** The uid of the claim file's task. */ uid?: string; imported?: number; pid?: number; /** A script's lease end. */ lease?: number; /** When the server first saw the holder dead. */ deadSince?: number; /** When the import reminder went. */ reminded?: number; /** A main opened for the claim (`boss_open_main {pool}`): held until then while its pi starts (review F007). */ opening?: number }
/** Phase C (§8): `sending` while a teammate's device has not acked the push, `sent` once it did; both on the item's home only. */
export type ItemState = "open" | "claimed" | "done" | "dropped" | "sending" | "sent";
export const ITEM_STATES: readonly ItemState[] = ["open", "claimed", "done", "dropped", "sending", "sent"];
/** A worker main the target opens for the item (§8, Phase C): its branch, base and model, checked there as a worker slip is. */
export interface PoolWorker { branch: string; base?: string; model?: string }
/** On the item's home: the teammate's device it was pushed to, the push, and what that device's board last said of it. */
export interface Away { team: string; device: string; label: string; pushId: string; at: number; acked?: number; ask?: string; remote?: { state: string; holder?: string; sha?: string; at: number } }
/** On the target: the device that pushed the item here and the push; offered only once `confirmed`; `reported` once its done went home. */
export interface From { team: string; device: string; label: string; pushId: string; at: number; confirmed?: number; reported?: number; worker?: PoolWorker; ask?: string }
export interface Item {
	v: 1; id: string; project: string; kind: "once" | "standing"; task: PoolTask;
	posted: { by: string; name?: string; at: number };
	for?: { session: string; until: number }; after?: string[];
	every?: number; due?: number; state: ItemState; claim?: Claim; /** Claims taken over the item's life: the next is `claims + 1`. */ claims?: number;
	runs: number; last?: { at: number; outcome: "done" | "returned" | "dropped"; by?: string; sha?: string };
	/** Returns in a row of a standing item (three hold it), and when it was held and its poster and tower told (§6). */ returns?: number; held?: { at: number; told?: number };
	history: { at: number; what: string; n?: number; by?: string; why?: string }[];
	/** Where the post sends it (Phase C): a teammate's device id or `auto`, and a worker for it there. */ device?: { to: string; worker?: PoolWorker };
	away?: Away; from?: From;
}

/** The holder a claim's `by` names: a session id, or `script:<label>`. */
export const isScript = (by: string) => by.startsWith("script:");

/**
 * Whether `it` may be claimed now: open, every `after` item done, a standing item due, and a directed item only by its main (`who`) until `until`. `who` is the claimant's lineage head, which the caller resolves;
 * left out, a directed item counts as claimable only past its `until`.
 */
export function claimable(it: Item, pool: readonly Item[], now: number, who?: string): boolean {
	if (it.state !== "open" || (it.from && it.from.confirmed === undefined)) return false; // a pushed item is offered only after its home confirmed it (Phase C)
	const byId = new Map(pool.map((x) => [x.id, x]));
	if ((it.after ?? []).some((id) => byId.get(id)?.state !== "done")) return false;
	if (it.kind === "standing" && (it.due ?? 0) > now) return false;
	if (it.for && now < it.for.until && it.for.session !== who) return false;
	return true;
}

/** A standing item's next `due` after a run's end: done plus `every`; a return at once, the third in a row held two hours (§6). A once item's `due` is unused. */
export function nextDue(it: Pick<Item, "every" | "returns">, at: number, outcome: "done" | "returned"): { due: number; returns: number; held?: true } {
	if (outcome === "done") return { due: at + (it.every ?? 0), returns: 0 };
	const returns = (it.returns ?? 0) + 1;
	return returns >= RETURNS_HELD ? { due: at + RETURN_HOLD_MS, returns, held: true } : { due: at, returns };
}

/** What the pool knows of a main to judge a claim and an offer (§4, "Who claims, and idle"). */
export interface PoolMain {
	session: string; name: string; kind?: string;
	/** It is its tab's main. */ tabMain: boolean;
	/** Closing, handed over or rotating. */ closing?: boolean;
	paused?: boolean; held?: boolean;
	paneStatus?: string; brokerIdle?: boolean;
	/** Points in use, and ready todos that do not wait. */ doing: number; ready: number;
	/** Subagents, trains, monitors and loops it runs. */ runs: number;
	covers(it: Item): boolean; fits(it: Item): boolean;
	idleSince?: number;
}
/** Why `m` may not claim `it`, or none (§4): a coordinator; a standing main for standing items and items for it; never an integrator, train, worker, tower, member or subagent. */
export function mayClaim(m: PoolMain, it: Item): string | undefined {
	if (!m.tabMain) return "only its tab's main claims pool work";
	if (it.from?.worker) return "a pushed item with a worker is opened by the sb server for its worker (Phase C)";
	const kind = m.kind ?? "coordinator";
	if (kind === "standing") { if (it.kind !== "standing" && it.for?.session !== m.session) return "a standing main claims standing items and items for it only"; }
	else if (kind !== "coordinator") return `a main of kind ${kind} claims no pool work`;
	if (m.closing) return "this main is closing, handed over or rotating";
	if (m.paused) return "this main is paused on its model quota";
	if (m.held) return "this device is held by another controller";
	if (!m.covers(it)) return "this main's topic does not cover the item's targets";
	if (!m.fits(it)) return "the item's points do not fit the device's room";
	return undefined;
}
/** Idle, so offered work: it may claim, its pane is not working and the broker shows it idle, nothing doing or ready, nothing running. */
export const idleFor = (m: PoolMain): boolean => m.tabMain && !m.closing && !m.paused && !m.held && m.paneStatus !== "working" && m.brokerIdle !== false && m.doing === 0 && m.ready === 0 && m.runs === 0;

export const offerKey = (item: string, session: string) => `${item}:${session}`;
/**
 * The offers of one look: for each claimable item, oldest first (a directed item to its main first), one idle main that may claim it, the topic-covering one longest idle first; one offer per main per look,
 * and none to a main offered that item within 30 minutes (`sent`, by `offerKey`).
 */
export function pickOffer(items: readonly Item[], mains: readonly PoolMain[], now: number, sent: Readonly<Record<string, number>>, pool: readonly Item[] = items): { item: Item; main: PoolMain }[] {
	const out: { item: Item; main: PoolMain }[] = [], taken = new Set<string>();
	const idle = mains.filter(idleFor).sort((a, b) => (a.idleSince ?? now) - (b.idleSince ?? now));
	const order = [...items].sort((a, b) => Number(Boolean(b.for && now < b.for.until)) - Number(Boolean(a.for && now < a.for.until)) || a.posted.at - b.posted.at);
	for (const it of order) {
		const m = idle.find((x) => !taken.has(x.session) && claimable(it, pool, now, x.session) && !mayClaim(x, it) && now - (sent[offerKey(it.id, x.session)] ?? -Infinity) >= OFFER_EVERY_MS);
		if (m) (taken.add(m.session), out.push({ item: it, main: m }));
	}
	return out;
}

/** A claim's holder as the server reads it (§4, the lease table). `completed`: its journal shows the claimed task completed. */
export type HolderFacts = { claim: Claim; completed?: boolean } & (
	| { kind: "live" | "handed" | "closed" }
	| { kind: "dead"; deadSince: number }
	| { kind: "closedout"; closeout: { at: number; taken?: boolean; expired?: boolean } }
	| { kind: "script"; pidAlive: boolean });
export type LeaseVerdict = "held" | "remind" | "return" | "done";
export function leaseVerdict(h: HolderFacts, now: number): LeaseVerdict {
	if (h.completed) return "done";
	switch (h.kind) {
		case "live": return h.claim.imported !== undefined ? "held" : now - h.claim.at >= CLAIM_IMPORT_MS ? "return" : now - h.claim.at >= CLAIM_REMIND_MS && h.claim.reminded === undefined ? "remind" : "held";
		case "handed": return "held";
		case "dead": return now - h.deadSince >= DEAD_HOLD_MS ? "return" : "held";
		case "closedout": return h.closeout.taken ? "held" : h.closeout.expired || now - h.closeout.at >= CLOSEOUT_HOLD_MS ? "return" : "held";
		case "closed": return "return";
		case "script": return h.pidAlive && (h.claim.lease ?? 0) > now ? "held" : "return";
	}
}

const ago = (at: number, now: number) => `${Math.max(0, Math.floor((now - at) / MIN))} min ago`;
const pts = (it: Item) => `${it.task.points ?? 1} pt${(it.task.points ?? 1) === 1 ? "" : "s"}`;
/** The offer to one idle main (§4, "The offer"). */
export const offerText = (it: Item, project: string, now: number) =>
	`sb: the pool of ${project} has work you can take: ${it.id} «${it.task.subject}» (${pts(it)}, posted by «${it.posted.name ?? it.posted.by}» ${ago(it.posted.at, now)}). Claim it with pool ${JSON.stringify({ action: "claim", item: it.id })}, then import the file it names; or leave it.`;
/** The notice to the project's tower when nobody idle may claim it (§4, "When nobody claims"). */
export const waitsText = (it: Item, project: string, now: number) =>
	`pool_waits: ${it.id} «${it.task.subject}» in ${project} has waited ${Math.floor((now - Math.max(it.posted.at, it.due ?? 0)) / MIN)} min and no main here is idle. Open one for it: boss_open_main ${JSON.stringify({ pool: it.id, request: `Take pool item ${it.id}.` })}; or leave it.`;
/** A standing item held after three returns in a row (§6), to its poster and the project's tower. */
/** To the holder of an item dropped while it held it (review F015). */
export const droppedText = (it: Item, project: string) => `pool_dropped: pool item ${it.id} «${it.task.subject}» in ${project} was dropped${it.history.at(-1)?.why ? ` (${it.history.at(-1)!.why})` : ""}; stop its work and delete your copy of it.`;
export const heldText = (it: Item, project: string) => `pool_held: standing item ${it.id} «${it.task.subject}» in ${project} went back to the pool ${it.returns ?? RETURNS_HELD} times in a row (last: ${it.history.at(-1)?.why ?? "returned"}); it is held until ${new Date(it.due ?? 0).toISOString()}. Find why its runs do not finish, or drop it with pool ${JSON.stringify({ action: "drop", item: it.id })}.`;
/** The claim's answer: the import call. */
export const claimedText = (it: Item, n: number, file: string) => `Claimed ${it.id} «${it.task.subject}» (claim ${n}). Now call todo ${JSON.stringify({ action: "import", path: file, append: true })}.`;
/** The fence's refusal of a stale copy. */
export const staleText = (it: Pick<Item, "id" | "history" | "claim">, holder?: string) => `sb: pool item ${it.id} was ${it.history.at(-1)?.what ?? "returned"}${it.claim ? ` and claimed by ${holder ?? it.claim.by.slice(0, 8)}` : ""}: this copy is stale; delete it`;
/** A history line kept to the last 20. */
export const withHistory = (it: Item, line: Item["history"][number]): Item["history"] => [...it.history, line].slice(-HISTORY);

/** `every` as `5m`, `2h`, `1d`: milliseconds between 5 minutes and 7 days, else a thrown reason. */
export function everyOf(text: string): number {
	const m = /^(\d+)\s*(m|h|d)$/.exec(text.trim());
	const ms = m ? Number(m[1]) * { m: MIN, h: HOUR, d: 24 * HOUR }[m[2] as "m" | "h" | "d"] : NaN;
	if (!(ms >= EVERY_MIN_MS && ms <= EVERY_MAX_MS)) throw new Error(`every has to be 5m to 7d (like "30m", "2h", "1d"), not ${JSON.stringify(text)}`);
	return ms;
}
