import { Type } from "typebox";
import type { Kit } from "./state.ts";
import { snapshotOfBranch } from "./todo.ts";
import { resolve } from "node:path";
import { deriveTopic, narrowTopic, pathsIn, readTopic, revOf, type Topic, TopicConflict, topicLine, type TopicInput, topicsDir, writeTopic } from "./topic.ts";
import { createTargets } from "./topicgate.ts";

// A main's own side of its topic (docs/specs/2026-11-30-topic-mains.md): the topic sb holds it to (the tower's record, a proposal, or the one sb derives once for a main that has none), `boss_topic` to show, reword
// or narrow it, and a promotion's proposal. Only the tower widens one (topictower.ts).

export const BOSS_TOPIC_DESCRIPTION =
	"Your topic: the name, one-line scope, and repos or app folders sb holds this main to; sb refuses workers, worktrees and todos outside it. No arguments shows it. name or scope rewords it; repos narrows it to entries it already covers. " +
	"Only the tower widens a topic: for work outside it, call_tower why route.";
/** The three parts of a topic; their limits (40, 160, 8 entries) are the code's to check and word (topic.ts). */
export const topicParameter = () => Type.Object({
	name: Type.Optional(Type.String()),
	scope: Type.Optional(Type.String()),
	repos: Type.Optional(Type.Array(Type.String(), { description: "Paths or repo names (name/app)." })),
});

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/** The paths the open todos already target: each open task's anchor and `metadata.cwd` (the migration keeps them in a derived topic). */
export function todoPaths(entries: readonly unknown[], cwd: string): string[] {
	const snap = snapshotOfBranch(entries), tasks = isObject(snap) && Array.isArray(snap.tasks) ? snap.tasks : [];
	return tasks.filter((t): t is Json => isObject(t) && t.status !== "completed" && t.status !== "deleted").flatMap((t) => [
		...(typeof t.anchor === "string" ? pathsIn(t.anchor, cwd) : []),
		...(isObject(t.metadata) && typeof t.metadata.cwd === "string" ? pathsIn(`cd ${JSON.stringify(t.metadata.cwd)}`, cwd) : []),
	]);
}

/** How long a launch or a worktree of the main's counts as its work in flight. */
export const BOUND_MS = 24 * 3600_000;
/**
 * The folders the main's own work already runs in (F001): each `subagent` it launched and each worktree it added (`git worktree add`, `herdr worktree add`) in the last 24 hours, the call taken (its result no
 * error, so a refused launch never counts). A derivation keeps them, and while the topic is provisional the gate lets work in their repositories through: a main's work in flight is never locked out before the
 * tower confirms its topic.
 */
export function boundPaths(entries: readonly unknown[], cwd: string, now: number): string[] {
	const failed = new Set<string>(), calls: { id: string; name: string; args: Json; at: number }[] = [];
	for (const e of entries) {
		const m = isObject(e) && e.type === "message" && isObject(e.message) ? e.message : undefined;
		if (!m) continue;
		if (m.role === "toolResult" && m.isError === true && typeof m.toolCallId === "string") failed.add(m.toolCallId);
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		const at = typeof m.timestamp === "number" ? m.timestamp : isObject(e) && typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
		for (const c of m.content) if (isObject(c) && c.type === "toolCall" && typeof c.id === "string" && typeof c.name === "string" && isObject(c.arguments)) calls.push({ id: c.id, name: c.name, args: c.arguments, at });
	}
	return calls.filter((c) => !failed.has(c.id) && Number.isFinite(c.at) && now - c.at <= BOUND_MS).flatMap((c) => {
		if (c.name === "subagent") return typeof c.args.cwd === "string" && c.args.cwd ? [resolve(cwd, c.args.cwd)] : [];
		if (c.name !== "bash" || typeof c.args.command !== "string") return [];
		return createTargets(c.args.command, cwd).filter((t) => t.what === "worktree").map((t) => t.repo);
	});
}

export interface Topics {
	/** The topic of this main now, derived and written once when it has none; none for a session that is no main. */
	current(cwd?: string): Topic | undefined;
	/** The folders of the main's work in flight (`boundPaths`), which a provisional topic lets through. */
	bound(cwd?: string): string[];
	/** Hands this main's topic to its successor (`boss_handover`): the same record, its scope, repos, `by` and tower kept, under the successor's session id. */
	inherit(to: string): Topic | undefined;
	/** A promotion's topic: a proposal, which never replaces the tower's record. */
	propose(input: TopicInput, cwd?: string): Topic | undefined;
	addTool(): void;
}

/**
 * `holds`: whether this session holds a topic now (index.ts, with topic.ts `holdsTopic`): a tab's main that is no integrator, no train, no tower, and not a tower run. `settle` runs first at a turn's start: the
 * kind's migration by name (mainduty.ts), so an `integ <project>` main is an integrator before anything is derived for it.
 */
export function createTopics(kit: Kit, holds: () => boolean, settle: () => void = () => {}): Topics {
	const { pi, cfg, s, me, guiDir } = kit, dir = topicsDir(guiDir);
	let cwdNow: string | undefined, registered = false;
	const cwdOf = (cwd?: string) => cwd ?? cwdNow ?? cfg.cwd();
	const isMain = holds;
	const current = (cwd?: string): Topic | undefined => {
		if (!isMain() || !me()) return undefined;
		const found = readTopic(dir, me());
		if (found) return found;
		const at = cwdOf(cwd);
		// The migration: a main of an older sb, or one promoted with no topic, gets one derived once, with the repositories it works in already; a tower's record that lands meanwhile stands (exclusive write).
		const derived = deriveTopic({ session: me(), name: pi.getSessionName() || s.ownName, tab: s.info.tab, cwd: at, paths: [...todoPaths(s.branch(), at), ...boundPaths(s.branch(), at, cfg.now())], now: cfg.now() });
		try { return writeTopic(dir, derived, { exclusive: true }); } catch { return derived; }
	};
	// The derivation runs where the main works: at the start of each of its turns, so the board shows a provisional topic before any gate asks.
	// boss_topic is registered at the join with the other net tools and active only while the session is a main (as sb_ward, wardtool.ts).
	pi.on("before_agent_start", (_event, ctx) => {
		cwdNow = (ctx as { cwd?: string } | undefined)?.cwd ?? cwdNow;
		settle();
		if (isMain()) current();
		if (!registered) return;
		const active = pi.getActiveTools(), want = isMain() ? [...new Set([...active, "boss_topic"])] : active.filter((name) => name !== "boss_topic");
		if (want.length !== active.length) pi.setActiveTools(want);
	});
	return {
		current,
		bound: (cwd) => boundPaths(s.branch(), cwdOf(cwd), cfg.now()),
		inherit(to) {
			const now = current();
			return now && to !== me() ? writeTopic(dir, { ...now, session: to }) : undefined;
		},
		propose(input, cwd) {
			if (!isMain() || !me()) return undefined;
			const now = readTopic(dir, me());
			if (now?.by === "tower") return now;
			const base = deriveTopic({ session: me(), name: pi.getSessionName() || s.ownName, tab: s.info.tab, cwd: cwdOf(cwd), now: cfg.now() });
			// The version it read: a tower's record that lands meanwhile stands, and the proposal gives way to it.
			try { return writeTopic(dir, { ...base, name: (input.name as string | undefined) ?? base.name, scope: (input.scope as string | undefined) ?? "proposed at the promotion", repos: (input.repos as string[] | undefined) ?? base.repos, by: "proposed" }, { expect: revOf(now) }); }
			catch (error) { if (error instanceof TopicConflict) return readTopic(dir, me()); throw error; }
		},
		addTool() {
			if (registered) return;
			registered = true;
			pi.registerTool({
				name: "boss_topic", label: "boss_topic", description: BOSS_TOPIC_DESCRIPTION, parameters: topicParameter(), defaultActive: false,
				execute: async (_id, params, _signal, _update, ctx) => {
					if (!isMain()) throw new Error("Only a tab's main has a topic; an integrator (its remit is its project's merge train), a member, a train, or a tower does not");
					const now = current(ctx?.cwd)!;
					const text = (t: Topic) => `${topicLine(t)}: ${t.scope}`;
					if (params.name === undefined && params.scope === undefined && params.repos === undefined) return { content: [{ type: "text", text: `Your topic: ${text(now)}${now.by === "tower" ? "" : ". The tower records a provisional topic when it routes you work; ask it with call_tower why route to confirm or widen it."}` }], details: now };
					const out = narrowTopic(now, params, cfg.now());
					if ("widens" in out) throw new Error(`Only the tower widens a topic, and ${out.widens.join(", ")} is outside yours. Ask it: call_tower {"why":"route","route":${JSON.stringify(out.widens[0])},"reply":true,"message":"widen my topic to take ${out.widens.join(", ")}: <why>"}`);
					const written = writeTopic(dir, out.topic, { expect: revOf(now) }); // refused when the tower wrote meanwhile: read it again
					return { content: [{ type: "text", text: `Your topic is now ${text(written)}.` }], details: written };
				},
			});
		},
	};
}
