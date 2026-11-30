import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Type } from "typebox";
import { checkText, clean } from "./board.ts";
import { advanceFork, createFork, crossings, dropFork, type Fork, FORK_ENTRY, FORK_IDS, forkRepos, forksDir, handoffPath, type LiveFacts, liveRefusal, readFork, readForks, runningChildren, stepAt, uncovered } from "./fork.ts";
import { panes } from "./herdr.ts";
import { subagents } from "./netdata.ts";
import { forkHandoff, forkMilestone, forkReminder, forkRequest } from "./forktext.ts";
import { owedOf } from "./owed.ts";
import type { Reach } from "./reach.ts";
import type { Kit } from "./state.ts";
import { GUARD_EVENT, type LedgerChange, READY_EVENT, v1Of } from "./todoledger.ts";
import { checkTopic, readTopic, topicsDir } from "./topic.ts";

// boss_fork (docs/specs/2026-11-30-boss-fork.md; the boss, 2026-11-30: 「fork ，可以把自己的一部分工作從現在的 topic 拉出，交給一個獨立的 main agent 處理 … 伴隨移動自己部分 todos 過去（已經派工的 todo 必須等結束）」), a main's side:
// the tool (reserve, move, ask the tower; the same call picks up a fork that stopped), the new main's side (the import seen, its milestone, the reminder while it has not imported), and the ledger guard `sb-fork`
// that refuses a move of a todo whose child still runs, whoever moves it.

export const BOSS_FORK_DESCRIPTION =
	"Main only: when your work splits in two, hand named todos to a new main the tower opens with its own topic. sb reserves its session, moves the todos, writes their handoff and asks the tower. Refused while a todo's subagent runs. " +
	"The same ids again pick up a fork that stopped.";
export const FORK_MESSAGE = "straw-boss-fork";
const parameters = () => Type.Object({
	ids: Type.Array(Type.Number()),
	topic: Type.Object({ name: Type.String(), scope: Type.String(), repos: Type.Optional(Type.Array(Type.String())) }, { description: "Your proposal; the tower decides." }),
	why: Type.String(),
	replies: Type.Optional(Type.Array(Type.String(), { description: "Ids of owed replies this work answers." })),
});

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const short = (id: string) => id.slice(0, 8);
/** The branch's pi-todo-ledger list (its newest `todo/v1` snapshot), or none beside rpiv-todo or with no list. */
const ledgerList = (entries: readonly unknown[]): { tasks: Json[]; receivedMoves?: string[] } | undefined => {
	for (let i = entries.length - 1; i >= 0; i--) {
		const v1 = v1Of(entries[i]);
		if (isObject(v1)) return { tasks: (v1.tasks as unknown[]).filter(isObject), ...(Array.isArray(v1.receivedMoves) ? { receivedMoves: v1.receivedMoves as string[] } : {}) };
	}
	return undefined;
};
const failed = (o: { isError: boolean; result?: { content?: { text?: string }[]; details?: unknown; isError?: boolean } }) => o.isError || o.result?.isError === true || (isObject(o.result?.details) && typeof o.result.details.error === "string");
const textOf = (o: { result?: { content?: { text?: string }[] } }) => (o.result?.content ?? []).map((c) => c.text ?? "").join(" ").trim();
type Nested = { executeTool(name: string, args: unknown): Promise<{ isError: boolean; result: { content: { text?: string }[]; details?: unknown; isError?: boolean } }> };

/** What sb sees of the children that may still run, read at each move (fork.ts `LiveFacts`): the registry, Herdr's panes, and this session's children that survive a restart of it. */
export async function liveFacts({ cfg, s }: Pick<Kit, "cfg" | "s">): Promise<LiveFacts> {
	const all = await panes(cfg.run).catch(() => undefined), mine = all?.find((p) => p.pane_id === s.at?.paneId);
	return { runs: runningChildren(), panes: all ?? "unknown", children: all ? subagents(mine, all, cfg.now()) : [] };
}
/** The ledger guard `sb-fork` (`moves: true`): a move whose batch holds a todo whose child still runs, or may, is refused, whoever calls `todo move`. Registered in every session that runs sb outside a subagent. */
export function registerForkGuard(kit: Kit): void {
	const { pi } = kit;
	const check = async (change: LedgerChange) => (change?.op === "move" && isObject(change.params) && Array.isArray(change.params.ids) && Array.isArray(change.before) ? liveRefusal(change.before, change.params.ids as number[], "move it", await liveFacts(kit)) : undefined);
	const register = () => pi.events?.emit?.(GUARD_EVENT, { v: 1, id: "sb-fork", imports: true, moves: true, check });
	register();
	pi.events?.on(READY_EVENT, (data) => { if (isObject(data) && data.v === 1) register(); });
}

export interface ForkDeps { holds(): boolean; duty(): string | undefined; remote(): boolean; callTower: Reach["callTower"]; read: Reach["read"]; refresh(): void }

export function createForks(kit: Kit, d: ForkDeps) {
	const { pi, cfg, s, me, role, guiDir, tell } = kit, dir = forksDir(guiDir);
	let registered = false;
	const busy = new Set<string>(); // the forks this process is reserving or moving now: a second call meanwhile never takes one for a stale reservation
	const nameOf = () => pi.getSessionName() || s.ownName || me().slice(0, 8);
	const refuseCaller = () => {
		if (d.remote()) throw new Error("A teammate's turn cannot split this main's work");
		if (s.isTower || role() === "tower") throw new Error("A tower does not fork: it opens mains, and holds no todos to fork");
		if (s.isTrain || role() === "train") throw new Error("A train does not fork: its steps are its own, and its list never moves");
		if (role() !== "main") throw new Error("Only a tab's main forks; a member promotes first (boss_promote)");
		if (d.duty() === "integrator") throw new Error("An integrator does not fork: its remit is its project's merge train, and it holds no topic");
		if (s.openedBy?.startsWith("link:")) throw new Error(`A main opened for a teammate's device (${s.openedBy.slice(0, 40)}) does not fork: its work would run outside the device's revoke and signed stop`);
	};
	/** The move through the ledger's own tool, so it runs the validation and guards a model's call runs; its move file's path, or the refusal. */
	const move = async (ctx: Nested, ids: number[], to: string, drop: boolean) => {
		const out = await ctx.executeTool("todo", { action: "move", ids, to, ...(drop ? { dropBlockers: true } : {}) });
		const path = isObject(out.result?.details) && typeof out.result.details.movePath === "string" ? out.result.details.movePath : undefined;
		return failed(out) || !path ? { refusal: textOf(out) || "the todo tool gave no move file" } : { path };
	};
	/** The fork's handoff file, from the tasks its move file holds. */
	const writeHandoff = (f: Fork) => {
		const tasks = ((JSON.parse(readFileSync(f.movePath!, "utf8")) as { tasks?: unknown }).tasks as unknown[]).filter(isObject);
		writeFileSync(handoffPath(dir, f.id), forkHandoff(f, tasks, f.topic), { mode: 0o600 });
	};
	/** Asks the tower to open the fork's main (`why=fork fork=<id>`); the record counts the ask. */
	const ask = async (f: Fork): Promise<{ fork: Fork; refusal?: string }> => {
		try {
			const own = readTopic(topicsDir(guiDir), me());
			await d.callTower(forkRequest(f, own?.by === "tower" ? own : undefined), undefined, true, "fork", { fork: f.id });
			return { fork: advanceFork(dir, f.id, "asked", { asks: f.asks + 1 }) ?? f };
		} catch (error) {
			return { fork: f, refusal: (error as Error).message };
		}
	};
	const askWords = (r: { refusal?: string }) => (r.refusal ? `the tower did not take the request (${clean(r.refusal, 200)}): call boss_fork again with the same ids to ask again` : "asked the tower of this workspace to open its main; the tower decides the topic and tells you which main took the work");

	/** A fork whose ids are tombstones moved to `to` already: rebuild what is missing (the record, the move file) and ask the tower again unless its main is live. */
	async function resume(ctx: Nested, to: string, ids: number[], tasks: Json[], params: { topic: { name: string; scope: string; repos?: string[] }; why: string }) {
		const cwd = (ctx as { cwd?: string }).cwd ?? cfg.cwd();
		const moved = tasks.filter((t) => ids.includes(t.id as number)), tomb = moved[0]!.moved as Json;
		let f = readFork(dir, to);
		const had = Boolean(f);
		f ??= createFork(dir, { v: 1, id: to, source: { id: me(), name: nameOf(), workspace: s.at?.workspaceId ?? "", cwd }, ids: [...ids].sort((a, b) => a - b), tasks: moved.map((t) => ({ id: t.id as number, ...(typeof t.uid === "string" ? { uid: t.uid } : {}), subject: String(t.subject) })), topic: checkTopic({ ...params.topic, repos: params.topic.repos ?? forkRepos(moved, cwd) }), why: checkText("why", params.why, 200), replies: [], step: "moved", at: cfg.now(), asks: 0, ...(typeof tomb.moveId === "string" ? { moveId: tomb.moveId } : {}) });
		if (f.step === "imported") return { text: `Fork ${short(to)} is done: main ${to} holds the todos as ${(f.imported?.ids ?? []).map((m) => `#${m.to}`).join(", ")}.`, details: f };
		mark(f, "fork", () => ({ owed: f!.replies.map((r) => r.id) })); // a stop after the move and before this mark left them owed here (fork-review-F003)
		const lost = !f.movePath || !existsSync(f.movePath);
		if (lost) {
			const out = await move(ctx, ids, to, false); // the ledger rebuilds the file from its tombstones, with no second move
			if ("refusal" in out) throw new Error(`Fork ${short(to)}: its move file could not be rebuilt (${clean(out.refusal, 300)}); nothing changed`);
			f = advanceFork(dir, to, "moved", { movePath: out.path, ...(typeof tomb.moveId === "string" ? { moveId: tomb.moveId } : {}) }) ?? f;
		}
		if (!existsSync(handoffPath(dir, to))) writeHandoff(f);
		const live = (await d.read()).sessions.some((x) => x.id === to);
		if (stepAt(f.step) >= stepAt("opened") && live) return { text: `Fork ${short(to)}: its main (session ${to}) is live and imports the todos; nothing more to do here.`, details: f };
		const what = !had || lost ? "the move was done, its record or move file was not" : stepAt(f.step) >= stepAt("opened") ? "its main is not live" : "the tower has not opened its main yet";
		const asked = await ask(f);
		d.refresh();
		return { text: `Picked up fork ${short(to)}: ${what}; ${asked.refusal ? askWords(asked) : "asked the tower again"}. The todos wait in ${asked.fork.movePath}.`, details: asked.fork };
	}

	pi.on("before_agent_start", async (event, ctx) => {
		if (registered) {
			const active = pi.getActiveTools(), want = d.holds() ? [...new Set([...active, "boss_fork"])] : active.filter((n) => n !== "boss_fork");
			if (want.length !== active.length) pi.setActiveTools(want);
		}
		// The new main's side: a fork made for this session that is not imported yet.
		const f = me() ? readFork(dir, me()) : undefined;
		if (f?.step === "imported") return void (await told(f));
		if (!f || !f.movePath) return undefined;
		const entries = (ctx as { sessionManager?: { getBranch(): readonly unknown[] } } | undefined)?.sessionManager?.getBranch() ?? s.branch(), list = ledgerList(entries);
		if (f.moveId && list?.receivedMoves?.includes(f.moveId)) return void (await imported(f, list.tasks)); // an import a crash kept from being marked
		// The turn the handoff starts carries the import call itself; every other turn before the import is reminded, the first of a main whose handoff never came too (fork-review-F001).
		const last = entries.findLastIndex((e) => isObject(e) && e.type === "message" && isObject(e.message) && e.message.role === "assistant");
		const carries = [(event as { prompt?: unknown }).prompt, (event as { message?: unknown }).message, ...entries.slice(last + 1).filter((e) => !(isObject(e) && e.customType === FORK_MESSAGE))].some((e) => JSON.stringify(e ?? "").includes(f.movePath!));
		return carries ? undefined : { message: { customType: FORK_MESSAGE, content: forkReminder(f, handoffPath(dir, f.id)), display: false } };
	});
	/** The import seen: the record says so with each old and new id, the move file goes, the replies that moved are owed here, and the tower gets the milestone. */
	async function imported(f: Fork, tasks: readonly unknown[]): Promise<void> {
		const ids = tasks.flatMap((t) => (isObject(t) && isObject(t.origin) && t.origin.session === f.source.id && f.ids.includes(t.origin.id as number) && t.status !== "deleted" ? [{ from: t.origin.id as number, to: t.id as number }] : [])).sort((a, b) => a.from - b.from);
		if (!ids.length) return;
		// The replies are this main's before the import counts (fork-review-F003): a stop between the two finds the import in receivedMoves and the mark already on the branch.
		if (f.replies.length) mark(f, "received", () => ({ owes: f.replies }));
		const done = advanceFork(dir, f.id, "imported", { imported: { at: cfg.now(), ids } }) ?? f;
		if (f.movePath) rmSync(f.movePath, { force: true });
		await told(done);
	}
	/** The tower's milestone of an import, once: a record that says the import counted and the tower was not told yet is told at the next turn's start. */
	const told = async (f: Fork) => {
		if (!f.imported || f.imported.told) return;
		try {
			await d.callTower(forkMilestone(f, f.imported.ids), undefined, false, "milestone", { fork: f.id });
			advanceFork(dir, f.id, "imported", { imported: { ...f.imported, told: cfg.now() } });
		} catch (error) {
			tell(`Straw Boss: the tower was not told of fork ${short(f.id)}'s import (${(error as Error).message}); sb tells it at the next turn`, "warning");
		}
	};
	/** A fork's mark on this branch (`straw-boss-fork`): `fork` on the source (the replies it handed away), `received` on the new main (those it took); written once per fork id, so a pickup after a stop adds none twice. */
	function mark(f: Fork, key: "fork" | "received", data: () => Json): void {
		if (!s.branch().some((e) => isObject(e) && e.customType === FORK_ENTRY && isObject(e.data) && e.data[key] === f.id)) pi.appendEntry(FORK_ENTRY, { v: 1, [key]: f.id, ...data() });
	}
	pi.on("tool_result", async (event, ctx) => {
		const input = event.input as Json | undefined;
		if (event.toolName !== "todo" || event.isError || !isObject(input) || input.action !== "import" || input.append !== true || typeof input.path !== "string" || !me()) return;
		const f = readFork(dir, me());
		if (!f || f.step === "imported" || !f.movePath || resolve((ctx as { cwd?: string } | undefined)?.cwd ?? cfg.cwd(), input.path) !== f.movePath) return;
		const tasks = isObject(event.details) && Array.isArray(event.details.tasks) ? event.details.tasks : ledgerList(s.branch())?.tasks ?? [];
		await imported(f, tasks);
	});

	return {
		addTool() {
			if (registered) return;
			registered = true;
			pi.registerTool({
				name: "boss_fork", label: "boss_fork", description: BOSS_FORK_DESCRIPTION, parameters: parameters(), defaultActive: false,
				execute: async (_id, params, _signal, _update, ctx) => {
					refuseCaller();
					const nested = ctx as unknown as Nested & { cwd?: string };
					if (typeof nested?.executeTool !== "function") throw new Error("This pi cannot run a tool from a tool (ctx.executeTool), which boss_fork needs to move the todos");
					const cwd = nested.cwd ?? cfg.cwd(), now = cfg.now(), entries = s.branch(), list = ledgerList(entries);
					if (!list) throw new Error("boss_fork moves todos with pi-todo-ledger (0.12.0 or later), and this session's list is not one (rpiv-todo, or no list yet)");
					const ids = [...new Set(params.ids)];
					if (!ids.length || ids.length > FORK_IDS || ids.length !== params.ids.length || ids.some((n) => !Number.isSafeInteger(n) || n < 1)) throw new Error(`ids is a list of 1 to ${FORK_IDS} distinct todo ids`);
					const batch = ids.map((id) => list.tasks.find((t) => t.id === id));
					const missing = ids.filter((_, i) => !batch[i]);
					if (missing.length) throw new Error(`${missing.map((n) => `#${n}`).join(", ")} ${missing.length === 1 ? "is" : "are"} not in your list`);
					const targets = new Set(batch.map((t) => (isObject(t!.moved) ? String(t!.moved.to) : "")));
					if (targets.size === 1 && !targets.has("")) return resume(nested, [...targets][0]!, ids, list.tasks, params).then(({ text, details }) => ({ content: [{ type: "text" as const, text }], details }));
					if (batch.some((t) => isObject(t!.moved))) throw new Error(`${batch.filter((t) => isObject(t!.moved)).map((t) => `#${String(t!.id)}`).join(", ")} moved with another fork already: fork the others with a call of their own, or repeat that fork's ids to pick it up`);
					const gone = batch.filter((t) => t!.status === "deleted");
					if (gone.length) throw new Error(`${gone.map((t) => `#${String(t!.id)}`).join(", ")} ${gone.length === 1 ? "is" : "are"} deleted`);
					const live = liveRefusal(list.tasks, ids, "fork again", await liveFacts(kit));
					if (live) throw new Error(live);
					const cut = crossings(list.tasks, new Set(ids));
					if (cut.open.length) throw new Error(`sb: ${cut.open.map(([a, b]) => `#${a} waits on #${b}`).join(", ")}, and one end stays: include ${[...new Set(cut.open.flat().filter((n) => !ids.includes(n)))].map((n) => `#${n}`).join(", ")} in ids, or finish it first; nothing moved`);
					const owed = owedOf(entries, me(), now), replies = (params.replies ?? []).map((id) => {
						const o = owed.find((x) => x.id === id);
						if (!o) throw new Error(`${clean(id, 80)} is no reply this main owes now${owed.length ? ` (it owes ${owed.map((x) => x.id).join(", ")})` : ""}`);
						return { id: o.id, from: o.from, at: o.at, text: o.text, tower: o.tower };
					});
					const moved = batch as Json[], topic = checkTopic({ ...params.topic, repos: params.topic.repos ?? forkRepos(moved, cwd) }), miss = uncovered(topic, moved, cwd); // a given topic and a derived one alike (fork-review-F004)
					if (miss) throw new Error(`sb: the proposed topic does not cover ${miss}: give repos that cover it, or leave repos out; nothing moved`);
					const why = checkText("why", params.why, 200);
					// A reserved fork of this main whose move committed nothing is stale: gone before the next one.
					for (const old of readForks(dir, now)) if (old.source.id === me() && old.step === "reserved" && !busy.has(old.id) && !list.tasks.some((t) => isObject(t.moved) && t.moved.to === old.id)) dropFork(dir, old.id);
					const id = randomUUID();
					busy.add(id);
					try {
						let f = createFork(dir, { v: 1, id, source: { id: me(), name: nameOf(), workspace: s.at?.workspaceId ?? "", cwd }, ids: [...ids].sort((a, b) => a - b), tasks: moved.map((t) => ({ id: t.id as number, ...(typeof t.uid === "string" ? { uid: t.uid } : {}), subject: String(t.subject) })).sort((a, b) => a.id - b.id), topic, why, replies, step: "reserved", at: now, asks: 0 });
						let out = await move(nested, ids, id, cut.settled > 0);
						// A move that committed but answered no file is the ledger's to rebuild: the same ids and destination again.
						const committed = () => ledgerList(s.branch())?.tasks.some((t) => ids.includes(t.id as number) && isObject(t.moved) && t.moved.to === id);
						if ("refusal" in out && committed()) out = await move(nested, ids, id, false);
						if ("refusal" in out) {
							if (!committed()) dropFork(dir, id);
							throw new Error(`The move was refused: ${clean(out.refusal, 600)}${committed() ? `. It committed: call boss_fork again with the same ids to pick up fork ${short(id)}` : "; nothing moved"}`);
						}
						const moveId = ledgerList(s.branch())?.tasks.find((t) => t.id === ids[0] && isObject(t.moved))?.moved as Json | undefined;
						mark(f, "fork", () => ({ owed: replies.map((r) => r.id) })); // the replies that moved leave this main's owed list, with the move
						f = advanceFork(dir, id, "moved", { movePath: out.path, ...(typeof moveId?.moveId === "string" ? { moveId: moveId.moveId } : {}) }) ?? f;
						writeHandoff(f);
						d.refresh();
						const asked = await ask(f);
						const list2 = f.tasks.map((t) => `#${t.id}`).join(", ");
						return { content: [{ type: "text" as const, text: `Moved ${list2} to fork ${short(id)} (session id ${id}, move file ${out.path}); ${askWords(asked)}. They are off your list and board now: do not work on them.${replies.length ? ` The replies ${replies.map((r) => r.id).join(", ")} went with them.` : ""}` }], details: asked.fork };
					} finally {
						busy.delete(id);
					}
				},
			});
		},
	};
}
