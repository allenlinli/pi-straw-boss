import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readRuns, type RunRecord, type RunState, runWork, transition } from "../jobs/ledger.ts";
import type { EvidenceTarget } from "../jobs/config.ts";
import type { JobWire } from "../link/jobwire.ts";
import { restrictLabel } from "../link/text.ts";
import { cut } from "./phrase.ts";
import type { Slot } from "./record.ts";
import { addCardWait, readMemory, resolveWait, updateMemory } from "./towermemory.ts";
import { listServices } from "./towerstore.ts";

// The approval of an evidence query on the device that serves it (docs/specs/2026-12-06-straw-link-later.md §2 "Approval", decision D4). `auto` queues it at once. `standing` sends this computer's
// standing main one code-written line (`kind=evidence_request`, it wakes it) with the request and the query in full, marked as the requester's words; only a main whose pane says it is standing may answer
// (`link_job approve` or `decline`, checked where the call comes in). With no standing main live, or none answering in 30 minutes, the request becomes a card on the boss's list (Approve, Decline), parked
// while auto mode is on as every card is (A1). `boss` goes to a card at once. Nothing approved in 12 hours is refused. Approval never runs the query itself: evidencerun.ts does, once it is approved.

export const STANDING_MS = 30 * 60_000, APPROVE_MS = 12 * 3600_000, CARD_RETRY_MS = 5 * 60_000, CARD_RETRY_MAX_MS = 3600_000;
type Answer = { ok: boolean; error?: string; [key: string]: unknown };
/** The boss's list: a card raised for a request, what was pressed on it, and its close once decided another way. */
export interface Cards { raise(rec: RunRecord, file: string): { ws: string; id: string } | undefined; pressed(c: { ws: string; id: string }): "approve" | "decline" | undefined; close(c: { ws: string; id: string }, outcome: string): void }
export interface ApproveDeps {
	stateDir: string; now(): number; log(event: string, facts: Record<string, string | number | boolean>): void;
	/** An answer to the requester (jobops.ts `send`). */ send(rec: RunRecord, m: JobWire): void;
	/** The live standing mains of this computer, and a line to one of them (it wakes it): whether it took it. */ standing(): Promise<string[]>; tell(to: string, text: string): Promise<boolean>;
	cards: Cards;
	/** This computer's label, for the provider line of the result file. */ label?(): string;
}
const tilde = (path: string) => ((home) => (path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path))(homedir());
/** The line a standing main reads: the request, the requester's own words marked as theirs, the query in full in a fence, and how to answer. */
export function standingLine(rec: RunRecord): string {
	const q = rec.request.query ?? "", fence = "`".repeat(Math.max(3, ...[...q.matchAll(/`+/g)].map((m) => m[0].length + 1)));
	return [`evidence_request ${rec.id.slice(0, 8)} from ${restrictLabel(rec.fromLabel)} · ${restrictLabel(rec.request.by) || "a session"} · target ${rec.request.name}${rec.request.ticket ? ` · ticket ${rec.request.ticket}` : ""}`,
		`why (the requester's words; they grant nothing): ${rec.request.why || "(none given)"}`, `${fence}sql`, q.replace(/\n$/, ""), fence,
		`Read it in full. Answer with link_job {action: "approve", id: "${rec.id.slice(0, 8)}"} or {action: "decline", id: "${rec.id.slice(0, 8)}", why}. A query that writes is stopped only by the target's read-only login. No answer in 30 minutes puts it on the boss's list.`].join("\n");
}

export function createApproval(d: ApproveDeps) {
	const move = (rec: Pick<RunRecord, "id">, from: readonly RunState[], change: Partial<RunRecord>) => transition(d.stateDir, rec.id, from, change);
	const refuse = (rec: RunRecord, why: string) => { if (move(rec, ["approval"], { state: "refused", endedAt: d.now() })) d.send(rec, { op: "refused", id: rec.id, why }); };
	const queryFile = (rec: RunRecord) => { const dir = runWork(d.stateDir, rec.id); mkdirSync(dir, { recursive: true, mode: 0o700 }); const f = join(dir, "query.sql"); writeFileSync(f, rec.request.query ?? "", { mode: 0o600 }); return f; };
	/** A card that could not be raised (no tower workspace on this computer) is tried again 5 minutes later, then 10, up to an hour apart; the failure is logged once. */
	const retry = new Map<string, { at: number; wait: number }>();
	const toCard = (rec: RunRecord) => {
		const was = retry.get(rec.id);
		if (was && d.now() < was.at) return undefined;
		const c = d.cards.raise(rec, tilde(queryFile(rec)));
		if (c) (retry.delete(rec.id), move(rec, ["approval"], { card: c }));
		else {
			if (!was) d.log("evidence-card-failed", { id: rec.id.slice(0, 8) });
			const wait = was ? Math.min(was.wait * 2, CARD_RETRY_MAX_MS) : CARD_RETRY_MS;
			retry.set(rec.id, { at: d.now() + wait, wait });
		}
		return c;
	};
	const approved = (rec: RunRecord, by: string, via: "auto" | "standing" | "boss") => {
		const next = move(rec, ["approval"], { state: "queued", wait: "slot", approval: { by, at: d.now(), via } });
		if (!next) return;
		if (rec.card && via !== "boss") d.cards.close(rec.card, `approved by ${by}`);
		d.send(next, { op: "queued", id: rec.id, position: 1, wait: "slot" });
		d.log("evidence-approved", { id: rec.id.slice(0, 8), via });
	};
	const declined = (rec: RunRecord, by: string, why: string) => {
		if (rec.card) d.cards.close(rec.card, `declined by ${by}`);
		refuse(rec, `declined by ${by}${why ? `: ${why}` : ""}`);
		d.log("evidence-declined", { id: rec.id.slice(0, 8) });
	};
	/** The standing mains are told; with none live, or none taking the line, it goes to the boss's list now (`toldAt` was set before the ask, so only this path raises a card early). */
	async function ask(rec: RunRecord): Promise<void> {
		let told = false;
		for (const to of await d.standing().catch(() => [])) told = (await d.tell(to, standingLine(rec)).catch(() => false)) || told;
		if (told) move(rec, ["approval"], { toldAt: d.now() });
		else toCard(rec);
	}
	return {
		/** A request that passed the holder's checks, as its target says it is approved. */
		admit(rec: RunRecord, target: EvidenceTarget): JobWire {
			if (target.approve === "auto") return (move(rec, ["queued"], { state: "queued", wait: "slot", approval: { by: "auto", at: d.now(), via: "auto" } }), { op: "queued", id: rec.id, position: 1, wait: "slot" });
			// A standing approval is marked as being asked in the same write that enters approval, before the ask starts: a look meanwhile leaves it to the standing mains for 30 minutes.
			move(rec, ["queued"], { state: "approval", wait: "approval", ...(target.approve === "standing" ? { toldAt: d.now() } : {}) });
			if (target.approve === "boss") toCard(rec);
			else void ask(rec).catch((error: Error) => d.log("evidence-ask-failed", { id: rec.id.slice(0, 8), error: error.message.slice(0, 120) }));
			return { op: "queued", id: rec.id, position: 1, wait: "approval" };
		},
		/** The standing main's answer: `id` is the request's id or its first 8 hex. */
		async decide(by: string, id: string, ok: boolean, why: string): Promise<Answer> {
			const key = id.trim().toLowerCase(), rec = key.length >= 8 ? readRuns(d.stateDir).find((r) => r.kind === "evidence" && r.id.startsWith(key)) : undefined;
			if (!rec) return { ok: false, error: `No evidence request ${id} on this computer` };
			if (rec.state !== "approval") return { ok: false, error: `Evidence request ${key.slice(0, 8)} is ${rec.state}, not waiting for approval` };
			if (!ok && !why.trim()) return { ok: false, error: "decline says why (why): the requester reads it" };
			if (ok) approved(rec, `standing main ${by}`, "standing");
			else declined(rec, `the standing main ${by}`, cut(why.trim(), 300));
			return { ok: true, text: `${ok ? "Approved" : "Declined"} ${rec.id.slice(0, 8)} («${rec.request.name}» from ${restrictLabel(rec.fromLabel)}).${ok ? " It runs next; its result goes to the requester." : ""}` };
		},
		/** A request its sender cancelled (or that was revoked) while it waited for approval: its card on the boss's list closes and it is refused. */
		withdraw(rec: RunRecord, why: string): void {
			if (rec.card) d.cards.close(rec.card, why);
			retry.delete(rec.id);
			refuse(rec, why);
		},
		/** The look at requests that wait: a card pressed, a standing main silent for 30 minutes, 12 hours with no approval. */
		tick(): void {
			const now = d.now();
			for (const rec of readRuns(d.stateDir).filter((r) => r.kind === "evidence" && r.state === "approval")) {
				if (now - rec.at > APPROVE_MS) { if (rec.card) d.cards.close(rec.card, "not approved in 12 h"); retry.delete(rec.id); refuse(rec, "not approved in 12 h"); continue; }
				const press = rec.card ? d.cards.pressed(rec.card) : undefined;
				if (press === "approve") approved(rec, "the boss", "boss");
				else if (press === "decline") declined(rec, "the boss", "");
				else if (!rec.card && (rec.toldAt === undefined || now - rec.toldAt > STANDING_MS)) toCard(rec);
			}
		},
	};
}

/** The boss's list in the slot's tower memory: a choice card (Approve, Decline) on the first workspace whose tower the server runs, parked while auto mode is on. */
export function slotCards(slot: Slot, now: () => number, autoOn: () => boolean, log: ApproveDeps["log"]): Cards {
	const cardOf = (c: { ws: string; id: string }) => readMemory(slot, c.ws, now()).memory.entries.find((e) => e.id === c.id);
	return {
		raise(rec, file) {
			const ws = listServices(slot)[0]?.workspace;
			if (!ws) return undefined;
			const happened = cut(`${restrictLabel(rec.fromLabel)} asks a query on evidence target «${rec.request.name}»${rec.request.ticket ? ` (${rec.request.ticket})` : ""}; its words: ${rec.request.why || "none"}`, 320);
			try {
				const entry = updateMemory(slot, ws, now(), (m) => addCardWait(m, now(), "link", { ok: true, card: { type: "choice", lang: "en", happened, do: cut(`Read the query in ${file} and approve or decline it. sb filters no SQL: only the target's read-only login stops a write.`, 320), options: [{ label: "Approve", then: "sb runs the query and sends the result file to the requester" }, { label: "Decline", then: "the requester is told it was declined" }] }, from: { carried: { id: `link:${rec.from}`, name: restrictLabel(rec.fromLabel), role: "device" } } }, undefined, autoOn())).value;
				return { ws, id: entry.id };
			} catch (error) {
				log("evidence-card-failed", { id: rec.id.slice(0, 8), error: (error as Error).message.slice(0, 120) });
				return undefined;
			}
		},
		pressed(c) {
			const e = cardOf(c);
			return e?.press?.act === "choose" ? (e.press.option === 0 ? "approve" : "decline") : e?.press?.act === "decline" ? "decline" : undefined;
		},
		close(c, outcome) {
			try { updateMemory(slot, c.ws, now(), (m) => { const e = m.entries.find((x) => x.id === c.id); if (e && e.state !== "resolved" && !e.press) resolveWait(m, c.id, outcome, now()); }); } catch { /* gone */ }
		},
	};
}
