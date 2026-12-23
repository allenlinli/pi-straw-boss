import { isAbsolute, join } from "node:path";
import { readDevice } from "../capacity.ts";
import { createQueue, isStarting, liveGrant, queueDir } from "../capqueue.ts";
import { dispatchFolder, openTarget } from "../host/main-facts.ts";
import { launchPick, type PickedLaunch } from "../host/main-launch.ts";
import { leadOf, leadProject } from "../lead.ts";
import { DispatchHandOver } from "../openlimits.ts";
import { isDispatched, mayOpen, newDispatch, stateOf, withOpenFailed } from "../pool/dispatch.ts";
import { holdsFor } from "../pool/lineage.ts";
import { passDispatch } from "../pool/pass.ts";
import { findItem, newUid, poolEnabled, poolKey, updateItem } from "../pool/store.ts";
import { physical, realDisk } from "../procs/worktree.ts";
import { checkRepos, repoAt, type TopicInput } from "../topic.ts";
import { openTopicParts, topicProblem } from "../topictower.ts";
import { handOver, openEvent, postForOpen, topicMiss } from "./dispatch.ts";
import { addEntry } from "./logbook.ts";
import { type Slot, towerId } from "./record.ts";
import type { Live } from "./towertypes.ts";

const allowed = new Set(["request", "pool", "project", "label", "topic", "duty", "model", "thinking", "thinkingBias", "pick"]);
function parse(raw: unknown) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(k => !allowed.has(k)) || ("duty" in raw && raw.duty !== "coordinator")) throw new Error("A lead opens only a coordinator: give request or pool, no role, sender, fork, adopt or forward");
	const { request, pool, project, label, topic, model, thinking, thinkingBias, pick } = raw as PickedLaunch & { request?: string; pool?: string; project?: string; label?: string; topic?: TopicInput };
	if ((request === undefined) === (pool === undefined) || [request, pool, project, label].some(x => x !== undefined && (typeof x !== "string" || !x.trim()))) throw new Error("Give a request or one pool item you hold");
	if (topic !== undefined && (!topic || typeof topic !== "object" || Array.isArray(topic) || topicProblem(topic, undefined))) throw new Error("Invalid coordinator topic: give name, scope and/or absolute repos");
	const repos = topic?.repos === undefined ? undefined : checkRepos(topic.repos);
	const { by, model: ref, thinking: level, thinkingBias: bias, ...audit } = launchPick({ model, thinking, thinkingBias, pick });
	return { request, pool, project, label, topic: repos ? { ...topic, repos } : topic, repos, launch: { model: ref, thinking: level, thinkingBias: bias, pick: { by, ...audit } } };
}

/** No new route: the workspace's own opener, a dispatch keyed by the same requester and words, and the same launch queue as workers. */
export async function leadOpen(slot: Slot, live: Live, now: () => number, session: string, raw: unknown) {
	const { stateDir } = slot, { workspace, label: workspaceLabel, id: tower } = live.record;
	const { request, pool, project, topic, repos, label, launch } = parse(raw);
	if (!poolEnabled(stateDir)) throw new Error("The pool is off; ask the tower to open a main");
	async function seat() {
		const { sessions, ps } = await live.reach!.read();
		const caller = sessions.find(s => s.id === session && s.herdrLocation?.workspace?.id === workspace);
		const pane = ps.find(p => p.pane_id === caller?.herdrLocation?.paneId), cwd = caller?.cwd || pane?.cwd;
		const own = cwd && leadProject(cwd);
		if (!caller || !cwd || !own || !own.ok || live.stopped || pane?.tokens?.sb_closing || pane?.tokens?.sb_opened_by?.startsWith("link:") || !holdsFor(stateDir, session, session) || leadOf(stateDir, own.project, sessions, ps)?.session.id !== session) throw new Error("Only the live holder of the project lead seat opens a coordinator");
		return { cwd, name: caller.name ?? session, project: own.project };
	}
	const lead = await seat(), held = pool ? findItem(stateDir, pool) : undefined;
	if (pool && (!held?.item.dispatch || !held.item.claim || !holdsFor(stateDir, held.item.claim.by, session))) throw new Error("Give a dispatched pool item you hold");
	const target = held ? held.item.task.metadata?.cwd ?? held.item.project : openTarget({ checkout: lead.cwd, project, repos });
	if (typeof target !== "string") throw new Error("Invalid project target");
	const made = held?.item ?? newDispatch({ event: openEvent(session, request!), requester: { id: session, name: lead.name }, tower, body: request!, project: poolKey(target).project, cwd: target, uid: newUid(), now: now() });
	if (!isDispatched(made)) throw new Error("Only dispatched work opens a main");
	const folder = dispatchFolder(made.project, target, false, made.project, project);
	function sameProject(path: string) {
		const at = isAbsolute(path) && realDisk.kind(path) === "dir" && leadProject(physical(path));
		if (!at || !at.ok || at.project !== lead.project) throw new Error(`A lead opens only in its project ${lead.project}: use absolute paths in that project`);
	}
	// A repository name alone can cover unrelated checkouts. Only concrete paths are in this grant.
	for (const path of [target, folder, ...(repos ?? [])]) sameProject(path);
	const miss = topicMiss(repos, made);
	if (miss) throw new Error(miss);
	const parts = openTopicParts({ given: topic, label: label ?? workspaceLabel, cwd: folder });
	const cap = join(stateDir, "capacity"), queue = createQueue(queueDir(cap), now, "main"), name = `boss_open_main ${made.id}`;
	const ticket = queue.find(session, name);
	if (ticket && isStarting(ticket, now())) throw new Error(`Already opening ${made.id}`);
	if ((ticket || readDevice(cap, now())?.pressure === "red") && !(ticket && liveGrant(ticket, now()))) {
		const { ticket: wait } = queue.add({ session, name, tier: "normal", points: 1 });
		throw new Error(`Device red or waiting for a grant: ${name} queued (${wait.id}). Repeat this call when notified.`);
	}
	const it = held ? made : postForOpen(stateDir, made);
	if (!held) {
		const refusal = mayOpen(it, tower) ?? topicMiss(repos, it);
		if (refusal) throw new Error(refusal);
	}
	const r = it.dispatch.requester;
	if (ticket) queue.mark(ticket.id, now());
	try {
		const opened = await live.open!({ request: it.task.description ?? it.task.subject, sender: r.tower ? tower : r.id, senderId: true, label, project: repoAt(folder)?.root, topic: parts, pool: it.id, ...launch,
			beforeClaim: async dir => {
				if ((await seat()).project !== lead.project || dir !== folder) throw new Error("The lead seat or target changed");
				for (const path of [dir, ...parts.repos]) sameProject(path);
				if (held) passDispatch(stateDir, held.key, it, session, now());
			} });
		if (ticket) queue.remove(ticket.id);
		addEntry(slot.dir, { kind: "dispatch", workspace, label: workspaceLabel, at: now(), from: { id: session, name: lead.name }, to: { id: opened.main, name: label ?? opened.main.slice(0, 8) }, text: `lead opened ${it.id} «${it.task.subject}»` }, now());
		return { text: `Opened coordinator ${opened.main} in ${opened.cwd} for ${it.id}.${held ? " Delete your old todo copy." : ""}\n${opened.modelLine ?? ""}`, details: { ...opened, item: it.id } };
	} catch (error) {
		if (ticket) queue.mark(ticket.id);
		if (!(error instanceof DispatchHandOver)) {
			// Before the opener claims, it has no reservation to release. Return only this post, never a retry's live claim.
			if (!held && it.task.uid === made.task.uid) updateItem(stateDir, poolKey(it.project).key, it.id, undefined, x =>
				isDispatched(x) && x.task.uid === made.task.uid && stateOf(x) === "fresh" ? withOpenFailed(x, now()) : undefined);
			throw error;
		}
		const moved = handOver({ stateDir, now, towerIdOf: ws => towerId(slot, ws) }, it, error.workspace, launch);
		if (ticket) queue.remove(ticket.id);
		return { text: `Nothing opened here. ${it.id} went to ${moved.dispatch.tower}, which holds its repository.`, details: { item: it.id, handed: moved.dispatch.tower } };
	}
}
