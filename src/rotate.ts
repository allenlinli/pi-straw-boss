import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { Type } from "typebox";
import { clean } from "./board.ts";
import { carryLines, writeCarry } from "./carry.ts";
import type { MainKind } from "./duty.ts";
import type { Fork } from "./fork.ts";
import { forkTaken } from "./forktext.ts";
import { handoverSnapshot, owesList, writeHandoverTodos } from "./handovertodo.ts";
import { todosOf } from "./items.ts";
import { moveHolds } from "./link/holds.ts";
import { REARM_TEXT } from "./moments.ts";
import { FORK_OWED_ENTRY, owedOf } from "./owed.ts";
import { markHandedOver } from "./roles.ts";
import { ROTATE_MESSAGE } from "./rotatestart.ts";
import { noteLedger } from "./server/ledger.ts";
import { ENTRY, type Kit, type Rotation } from "./state.ts";
import { boundTickets, ticketsLine } from "./teamwork.ts";
import { snapshotOfBranch } from "./todo.ts";
import { type Topic, topicsDir, writeTopic } from "./topic.ts";
import { steerKept } from "./host/result-delivery.ts";

// boss_rotate (docs/specs/2026-11-30-boss-rotate.md): a main rotates its session in its own pane. The tool checks and schedules; it hands pi the line `/sb-rotate <token>`, which pi runs as an extension command
// (never a prompt, never the editor), and the command waits for the turn's end, checks again, and calls pi's own `ctx.newSession`. Its `setup` writes the new session's state; rotatestart.ts is the new session's side.

export const ROTATE_COMMAND = "sb-rotate";
export const BOSS_ROTATE_DESCRIPTION =
	"Main only: rotate your session in this pane (a fresh pi session, as /new) keeping your name, kind, topic, forks, owed replies and tab. Call with reason alone before writing the handoff; then with its path. " +
	"Runs when your turn ends; refused while a subagent, monitor, loop, watch or train step of yours runs.";
const parameters = () => Type.Object({
	handoff: Type.Optional(Type.String({ description: "Existing handoff path (absolute or cwd-relative)." })),
	reason: Type.String({ description: "One line of at most 200 characters." }),
});

export interface RotateDeps {
	/** What still runs for this session (stillruns.ts): `gather` does the awaits (the watch list, Herdr's panes); `verdict` reads the dialogs, monitors and loops then, with no await; a read that failed counts. */
	probe: { gather(): Promise<unknown>; verdict(facts: never): string[] };
	/** A teammate's turn (link). */
	remote(): boolean;
	topics: { current(): Topic | undefined };
	forks: { ready(ctx?: unknown): Promise<{ forks: Fork[]; kept: string[] }>; pass(forks: readonly Fork[], to: string): { went: Fork[]; kept: string[] } };
	/** The main steps down at once, before newSession (membership.ts `resign`), and claims the tab again as any session does when the rotation stops before pi's teardown. */
	membership: { resign(): void; reclaim(): Promise<{ promoted: boolean; text: string }> };
}
interface Scheduled { token: string; handoff: string; reason: string; forks: Fork[]; kept: string[]; /** The list is owed to the new session: written, or its export failed (G2). */ carry?: boolean }
type Ctx = { hasPendingMessages?(): boolean; cwd?: string; ui?: { notify?(text: string, level?: string): void } };
type CommandCtx = Ctx & { waitForIdle?(): Promise<void>; newSession?(o: { parentSession?: string; setup?: (sm: SessionWriter) => Promise<void> }): Promise<{ cancelled: boolean }> };
/** What `setup` gets: pi's session manager of the new session, before anything of it is flushed. */
interface SessionWriter { getSessionId(): string; appendCustomEntry(customType: string, data: unknown): unknown; appendSessionInfo?(name: string): unknown }

/** The new session's first message: who rotated and why, the import, the handoff, and what sb carried or could not. Facts only; the session-rotation rule says the rest. */
export const rotationPrompt = (r: { name: string; from: string; reason: string; handoff: string; todosPath?: string; fromFile?: string; carry?: boolean; duty?: MainKind; forks: string; problems: string[] }) => [
	`Straw Boss: this session took over from ${r.name} (session ${r.from}) in the same pane: it rotated itself with boss_rotate, and pi started this fresh session; its reason: ${r.reason}.`,
	...carryLines({ ...(r.todosPath ? { todosPath: r.todosPath } : {}), ...(r.fromFile ? { fromFile: r.fromFile } : {}), carry: r.carry ?? Boolean(r.todosPath) }, "its"),
	`Read the handoff file ${r.handoff} now and follow it as your session-rotation rule describes: take up the handoff todo and file it names, and recreate the monitors and loops it lists. sb carried over the replies it owed and reminds you of each.`,
	...(r.duty === "standing" ? [REARM_TEXT] : []),
	`Your name, kind (${r.duty ?? "coordinator"}), topic and tab are the old session's. The old session is gone: there is no one to tell that you took over.`,
	...(r.forks ? [r.forks] : []),
	...(r.problems.length ? [`sb could not hand on: ${r.problems.join("; ")}. Tell the tower with call_tower if your work needs it.`] : []),
].join("\n");

export function createRotate({ pi, cfg, s, me, role, guiDir }: Kit, d: RotateDeps) {
	let scheduled: Scheduled | undefined, underWay = false, torn = false, registered = false;
	const shown = new Set<string>(); // the tickets whose team_work reminder this session showed
	pi.on("session_shutdown", () => void (torn = true));
	const tickets = () => boundTickets(pi, handoverSnapshot(snapshotOfBranch(s.branch())).data?.tasks);
	/** What a rotation would retire: what runs, a queued message, an open train step. Sync: `facts` are the probe's awaited reads, gathered before (rotate review round 2, F002). */
	const blockers = (ctx: Ctx | undefined, facts: unknown) => {
		const steps = (todosOf(snapshotOfBranch(s.branch())) ?? []).filter((t) => t.sb && (t.status === "pending" || t.status === "in_progress"));
		return [
			...d.probe.verdict(facts as never),
			...(ctx?.hasPendingMessages?.() ? ["messages wait in your queue: read them first"] : []),
			...(steps.length ? [`open train step ${steps.map((t) => `#${t.id}`).join(", ")}: finish or return it first`] : []),
		];
	};
	const callerRefusal = (): string | undefined => {
		if (s.remoteOrigin || d.remote()) return "A teammate's turn cannot rotate this main's session";
		if (s.isTower || role() === "tower") return "A tower does not rotate: boss_rotate is a main's";
		if (role() === "train") return "A train does not rotate: it ends with its milestone report";
		if (role() !== "main") return "Only a tab's main rotates its session; a chatter has no role to pass on";
		if (s.openedBy?.startsWith("link:")) return `A main opened for a teammate's device (${s.openedBy.slice(0, 40)}) does not rotate: its new session would run outside the device's revoke and signed stop`;
		if (s.closing) return "Not rotated: this session is closing";
	};
	const regular = (path: string) => { try { return lstatSync(path).isFile(); } catch { return false; } };
	/**
	 * Every refusal in one place (rotate review F002, round 2 F002): the probe's async reads come first, its only await; then every sync check is read after it: the dialogs, monitors, loops, subagents and watches
	 * the probe gathered or reads now, a queued message, the train steps, the caller, the handover state, the handoff file, and the tickets not yet shown. The tool runs it, and the command again right before
	 * newSession with no await between, so nothing that changed in between (a handover, a deleted handoff, a monitor started while the probe waited) is missed.
	 */
	const refusal = async (ctx: Ctx | undefined, handoff: string): Promise<string | undefined> => {
		const facts = await d.probe.gather();
		const blocking = blockers(ctx, facts), caller = callerRefusal();
		if (caller) return caller;
		if (s.saved.successor?.main) return `Not rotated: this main handed over to session ${s.saved.successor.main} already, and its work is that session's`;
		if (s.saved.handoverFrom) return `Not rotated: you took over from session ${s.saved.handoverFrom} and have not told it yet: tell it with call_peer (to: caller) first`;
		if (!regular(handoff)) return `Not rotated: the handoff file ${handoff} does not exist (or is no regular file): write it first`;
		if (blocking.length) return `Not rotated: ${blocking.join("; ")}. A rotation would retire it: wait for it, or stop it, then call boss_rotate again`;
		const bound = tickets(), unseen = bound.filter((t) => !shown.has(t));
		if (unseen.length) return (unseen.forEach((t) => shown.add(t)), `Not rotated: hand off the tickets first.${ticketsLine(bound)} Then call boss_rotate again with the same handoff.`);
	};
	/** The old session stays: its model hears why at once, in a message that starts a turn. `back`: its claim of the tab again, when it had stepped down; a session that took the tab meanwhile keeps it. */
	const stay = (why: string, back?: { promoted: boolean; text: string }) => {
		const role = !back || back.promoted ? "This session stays the tab's main and" : `This session stepped down for the rotation and could not take the tab back (${clean(back.text, 200)}); it`;
		try { steerKept(pi, { customType: ROTATE_MESSAGE, content: `sb: the rotation did not happen: ${why}. ${role} still owns everything it had (its topic, forks, owed replies, held devices and wait cards). Call boss_rotate again once that is settled.`, display: true }, { triggerTurn: true }); } catch { /* the session is gone already */ }
	};
	/** A rotation that stopped after the main stepped down (or tried to) and before pi's teardown: the main claims its tab again, after the owner acked the step-down, and is told what the claim got. */
	const back = async (why: string) => {
		stay(why, await d.membership.reclaim().catch((error) => ((s.rotating = false), { promoted: false, text: (error as Error).message })));
	};

	/** `setup` of pi's newSession: the old session is torn down, so only the plain data gathered before is used; every write is its own, and one that fails is named in the first message. */
	function handOn(sm: SessionWriter, p: Scheduled & { todosPath?: string }, o: { from: string; file?: string; name: string; pane: string; tab: string; workspace: string; duty?: MainKind; openedBy?: string; topic?: Topic; owed: ReturnType<typeof owedOf>; now: number }) {
		const to = sm.getSessionId(), problems: string[] = [];
		const step = (what: string, write: () => unknown) => { try { write(); } catch (error) { problems.push(`${what} (${clean((error as Error).message, 160)})`); } };
		if (o.topic) step("your topic", () => writeTopic(topicsDir(guiDir), { ...o.topic!, session: to }));
		const forks = d.forks.pass(p.forks, to);
		step("the devices you held", () => moveHolds(join(guiDir, "link"), o.now, o.from, to));
		if (o.file) step("the old session's role record", () => markHandedOver(guiDir, o.file!, { at: o.now, to, tab: o.tab, pane: o.pane, rotated: true }));
		if (p.carry) step("the todo carry", () => writeCarry(guiDir, to, { from: o.from, ...(o.file ? { fromFile: o.file } : {}), ...(p.todosPath ? { todosPath: p.todosPath } : {}), at: o.now })); // the guard sb-carry holds new todos until the import (carry.ts)
		noteLedger(guiDir, { kind: "handover", id: to, session: o.from, workspace: o.workspace, why: "rotate" }, o.now, () => {});
		const forkText = [...(forks.went.length ? [forkTaken({ name: o.name, id: o.from }, forks.went)] : []), ...p.kept, ...forks.kept].join(" ");
		const prompt = rotationPrompt({ name: o.name, from: o.from, reason: p.reason, handoff: p.handoff, ...(p.todosPath ? { todosPath: p.todosPath } : {}), ...(o.file ? { fromFile: o.file } : {}), carry: Boolean(p.carry), ...(o.duty ? { duty: o.duty } : {}), forks: forkText, problems });
		const rotation: Rotation = { from: o.from, name: o.name, ...(o.file ? { file: o.file } : {}), pane: o.pane, tab: o.tab, at: o.now, prompt };
		try {
			if (o.name) sm.appendSessionInfo?.(o.name);
			sm.appendCustomEntry(ENTRY, { rotation, ...(o.duty ? { duty: o.duty, dutyFrom: null, dutyWhy: `rotated from session ${o.from}`, dutyAt: o.now } : {}), ...(o.openedBy ? { openedBy: o.openedBy, openedPane: o.pane } : {}) });
			if (o.owed.length) sm.appendCustomEntry(FORK_OWED_ENTRY, { owes: o.owed.map(({ id, from, at, text, tower }) => ({ id, from, at, text, tower })) });
		} catch (error) {
			process.stderr.write(`straw-boss: the new session of ${o.from} did not take sb's entries: ${(error as Error).message}\n`);
		}
	}

	/** The command's run: after the turn, checked again, then pi's own newSession. */
	async function run(p: Scheduled, c: CommandCtx) {
		if (typeof c.newSession !== "function" || typeof c.waitForIdle !== "function") return stay("this pi cannot replace its session from an extension command (ctx.newSession)");
		await c.waitForIdle();
		const no = await refusal(c, p.handoff); // after the last await: nothing below awaits before newSession
		if (no) return stay(no.replace(/^Not rotated: /, ""));
		// Plain data only from here: pi's teardown ends this session's pi, its context, and its intercom id before `setup` runs.
		// The list is exported again now, at the turn's end (rotate review F003): what the turn changed after the call goes with it, and a write that fails leaves no file to import (handovertodo.ts).
		let todosPath: string | undefined, carry = true; // a failed export still owes the list: the first message names the session file's import (G2)
		try { const t = writeHandoverTodos(p.handoff, snapshotOfBranch(s.branch())); [todosPath, carry] = [t.path ?? undefined, owesList(t)]; } catch { /* no file: the first message says so */ }
		const now = cfg.now(), from = me(), o = { from, ...(s.file ? { file: s.file } : {}), name: pi.getSessionName() || s.ownName || from.slice(0, 8), pane: s.at.paneId, tab: s.at.tabId, workspace: s.at.workspaceId, ...(s.duty ? { duty: s.duty } : {}), ...(s.openedBy ? { openedBy: s.openedBy } : {}), owed: owedOf(s.branch(), from, now), now };
		const topic = d.topics.current();
		// The main steps down now (rotate review round 3): the tab's record no longer names it, so the new session's ordinary claim finds no main even while the broker still lists this id. No claim
		// ever replaces a live main; a member that claims in the gap keeps the tab, and the new session stays a member.
		let asked = false;
		try {
			d.membership.resign(); // inside the try (rotate review round 4, F009): a throw here is a stop before the teardown, rolled back as one; nothing awaits between it and newSession
			asked = true;
			const out = await c.newSession({ ...(o.file ? { parentSession: o.file } : {}), setup: async (sm) => handOn(sm, { ...p, carry, ...(todosPath ? { todosPath } : {}) }, { ...o, ...(topic ? { topic } : {}) }) });
			if (out?.cancelled) await back("pi cancelled the new session (an extension's session_before_switch refused it)");
		} catch (error) {
			if (!torn) return back(`${asked ? "pi could not start the new session" : "this main could not step down"}: ${clean((error as Error).message, 200)}`);
			process.stderr.write(`straw-boss: the rotation of session ${from} failed after pi ended it: ${(error as Error).message}\n`);
		}
	}

	// Registered at the factory, as /boss is: pi looks a command up when it runs the line.
	pi.registerCommand(ROTATE_COMMAND, {
		description: "sb's own step of boss_rotate (typing it does nothing)",
		handler: async (args, ctx) => {
			const p = scheduled;
			if (!p || args.trim() !== p.token) return void (ctx as Ctx).ui?.notify?.("sb: no rotation of this session is scheduled here; a main schedules one with boss_rotate.", "info");
			[scheduled, underWay] = [undefined, true];
			try { await run(p, ctx as CommandCtx); } finally { underWay = false; }
		},
	});
	return {
		/** boss_rotate, with the net tools of a joined session. */
		addTool() {
			if (registered) return;
			registered = true;
			pi.registerTool({
				name: "boss_rotate", label: "boss_rotate", description: BOSS_ROTATE_DESCRIPTION, parameters: parameters(),
				execute: async (_id, { handoff, reason }, _signal, _update, ctx) => {
					const caller = callerRefusal();
					if (caller) throw new Error(caller);
					const why = reason.replace(/\s+/g, " ").trim(), bound = tickets();
					if (!why || why.length > 200) throw new Error("reason is required: one line of 1 to 200 characters");
					if (handoff === undefined) {
						bound.forEach((t) => shown.add(t));
						return { content: [{ type: "text" as const, text: `No rotation yet.${ticketsLine(bound)} Write the handoff (the goal, the anchor and its last result, the monitors and loops to recreate, the replies you owe, the user's last words), then call boss_rotate with its path and reason.` }], details: { prepared: true } };
					}
					const path = isAbsolute(handoff) ? handoff : resolve((ctx as Ctx)?.cwd ?? process.cwd(), handoff);
					if (underWay) throw new Error("A rotation of this session is under way: wait for it");
					const no = await refusal(ctx as Ctx, path);
					if (no) throw new Error(no);
					if (typeof pi.sendUserMessage !== "function") throw new Error("This pi cannot run a command for a tool (pi.sendUserMessage), which boss_rotate needs");
					let todos: ReturnType<typeof writeHandoverTodos>;
					try { todos = writeHandoverTodos(path, snapshotOfBranch(s.branch())); } catch (error) { todos = { written: false, path: null, count: 0, reason: String(error) }; }
					const made = await d.forks.ready(ctx);
					// A schedule that pi never ran (the line went nowhere) is replaced: the newest call is the one that counts.
					const p: Scheduled = (scheduled = { token: randomUUID(), handoff: path, reason: why, forks: made.forks, kept: made.kept });
					pi.sendUserMessage(`/${ROTATE_COMMAND} ${p.token}`, { expandPromptTemplates: true });
					const what = todos.written ? `Wrote ${todos.count} tasks to ${todos.path}; sb writes the list again when the turn ends, and the first message says to import that.` : `No todos file written (0 tasks exported): ${todos.reason}.`;
					return { content: [{ type: "text" as const, text: `sb rotates this session once this turn ends, so end your turn now and start nothing more (a monitor, loop, watch or subagent stops it): pi starts a fresh session in this pane under your name and kind, with your topic, forks and owed replies, and its first message names ${path}. ${what}${made.kept.length ? ` ${made.kept.join(" ")}` : ""}` }], details: { scheduled: true, todos } };
				},
			});
		},
	};
}
export type Rotate = ReturnType<typeof createRotate>;
