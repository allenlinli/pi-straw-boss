import { closeoutOf } from "../closeout.ts";
import { forksDir, readFork } from "../fork.ts";
import type { Pane, Session } from "../herdr.ts";
import { findItem, poolKey } from "../pool/store.ts";
import { netMembers } from "../reach.ts";
import { readTopic, repoAt, topicsDir, type Topic, type TopicInput } from "../topic.ts";

export interface MainFacts { folder: string; sender: { name: string; kind: string }; proposed?: TopicInput; pick?: Topic["pick"] }
interface Source {
	stateDir: string; checkout: string; workspace: string; net: { sessions: Session[]; ps: Pane[] };
	sender: string; fork?: string; adopt?: string; pool?: string;
	/** A dispatched open's target, before the server posts or claims the item. */
	dispatch?: { cwd: string; sender: { id: string; name?: string; tower?: true } };
}

/** The dispatch target's checkout (including a submodule), otherwise this workspace's checkout or the item's project. */
export function dispatchFolder(project: string, cwd: unknown, hereHas: boolean, checkout: string): string {
	const target = typeof cwd === "string" ? repoAt(cwd) : undefined;
	return target && (target.repo === project || target.root.startsWith(`${project}/`)) ? target.root : hereHas ? checkout : project;
}

/** Read only the opening facts; neither a pool conversion nor a reservation may precede config validation. */
export function mainFacts(o: Source): MainFacts {
	const fork = o.fork ? readFork(forksDir(o.stateDir), o.fork) : undefined;
	const adopted = o.adopt ? closeoutOf(o.stateDir, o.adopt.trim())?.record.main : undefined;
	const found = o.pool ? findItem(o.stateDir, o.pool) : undefined, item = found?.item;
	const requester = item?.dispatch?.requester ?? o.dispatch?.sender;
	const asked = requester?.id ?? o.sender;
	const members = netMembers(o.net.sessions, o.net.ps);
	const member = members.find(m => m.s.id === asked) ?? members.find(m => m.s.name === asked);
	const name = member?.s.name ?? requester?.name ?? fork?.source.name ?? adopted?.name ?? asked;
	const kind = requester?.tower ? "tower" : member?.duty ?? (member?.role === "main" ? "coordinator" : member?.role) ?? adopted?.kind ?? "unknown";
	let folder = fork?.source.cwd ?? adopted?.cwd ?? item?.project ?? o.checkout;
	if (item?.dispatch || o.dispatch) {
		const at = found ? { key: found.key, project: found.item.project } : poolKey(o.dispatch!.cwd);
		const here = o.net.ps.some(p => p.workspace_id === o.workspace && p.cwd && poolKey(p.cwd).key === at.key);
		folder = dispatchFolder(at.project, item?.task.metadata?.cwd ?? o.dispatch?.cwd, here, o.checkout);
	}
	const session = fork?.id ?? adopted?.session, prior = session ? readTopic(topicsDir(o.stateDir), session) : undefined;
	const proposed = fork?.topic ?? prior;
	return { folder, sender: { name, kind }, ...(prior?.pick && { pick: prior.pick }), ...(proposed ? { proposed: { name: proposed.name, scope: proposed.scope, repos: proposed.repos } } : {}) };
}
