import { isAbsolute, join } from "node:path";
import { closeoutOf } from "../closeout.ts";
import { OpenLimitError } from "../openlimits.ts";
import { physical, realDisk } from "../procs/worktree.ts";
import { forksDir, readFork } from "../fork.ts";
import type { Pane, Session } from "../herdr.ts";
import { findItem, poolKey } from "../pool/store.ts";
import { netMembers } from "../reach.ts";
import { checkEntry, readTopic, repoAt, topicCovers, topicsDir, type Topic, type TopicInput } from "../topic.ts";

export interface MainFacts { folder: string; sender: { name: string; kind: string }; proposed?: TopicInput; pick?: Topic["pick"] }
interface Source {
	stateDir: string; checkout: string; workspace: string; net: { sessions: Session[]; ps: Pane[] };
	sender: string; fork?: string; adopt?: string; pool?: string; project?: string; converting?: boolean;
	/** A dispatched open's target, before the server posts or claims the item. */
	dispatch?: { cwd: string; sender: { id: string; name?: string; tower?: true } };
}

/** A local dispatch names a checkout, never an arbitrary working directory. Compare checkout roots, not pool keys: siblings can share a pool. */
function mainProject(raw: unknown): string | undefined {
	if (raw === undefined) return;
	const error = new OpenLimitError("project must be the absolute path of an existing Git checkout root (~/ is allowed)");
	let path: string;
	try { path = checkEntry(raw, 1); } catch { throw error; }
	if (!isAbsolute(path) || realDisk.kind(path) !== "dir") throw error;
	const at = repoAt(path);
	if (!at || at.rel) throw error;
	return at.root;
}

/** A route path wins. Otherwise disambiguate the topic by checkout, never by list order. A named route must describe that same repository. */
export function openTarget(o: { project?: string; route?: string; at?: string; repos?: readonly string[]; checkout: string }): string {
	const project = mainProject(o.project);
	if (o.at) {
		if (project && repoAt(o.at)?.root !== project) throw new OpenLimitError(`The route to ${o.at} is not in project ${project}`);
		return o.at;
	}
	const paths = (o.repos ?? []).filter(p => isAbsolute(p));
	// A folder outside Git is its own pool project (2026-12-02-todo-pool.md, Terms). An explicit project still requires a checkout.
	const roots = new Set(project ? [project] : paths.map(path => {
		const at = repoAt(path);
		if (at) return at.root;
		const folder = physical(path);
		if (realDisk.kind(folder) !== "dir" || poolKey(folder).project !== folder) throw new OpenLimitError(`No standalone pool project at ${path}`);
		return folder;
	}));
	if (roots.size > 1) throw new OpenLimitError("The topic names several projects; give one project explicitly");
	const root = roots.values().next().value ?? o.checkout;
	if (o.route) {
		const [name, ...parts] = o.route.trim().split("/");
		const path = join(root, ...parts);
		if (!name || parts.includes("..") || !topicCovers({ repos: [name] }, root) || repoAt(path)?.root !== repoAt(root)?.root)
			throw new OpenLimitError(`Cannot match route ${o.route} to ${root}; give the matching project`);
		return path;
	}
	if (!project) return paths[0] ?? root;
	if (!o.repos || topicCovers({ repos: [...o.repos] }, project)) return project;
	const candidates = paths.filter(path => repoAt(path)?.root === project);
	if (candidates.length !== 1) throw new OpenLimitError(`The topic must identify one target in project ${project}`);
	return candidates[0]!;
}

/** The target, not a pane elsewhere in the same pool, determines which checkout to start. */
export function dispatchFolder(project: string, cwd: unknown, hereHas: boolean, checkout: string, expected?: string): string {
	const target = typeof cwd === "string" && isAbsolute(cwd) ? repoAt(cwd) : undefined;
	if (target && poolKey(target.root).project !== project) throw new OpenLimitError(`Dispatch target ${target.root} does not belong to pool project ${project}`);
	const dir = target?.root ?? (hereHas && poolKey(checkout).project === project ? checkout : project);
	if (expected !== undefined && (mainProject(expected) !== dir || target?.root !== dir)) throw new OpenLimitError(`The dispatch target ${String(cwd)} does not match project ${expected}`);
	return dir;
}

export function joinedFolder(dir: string, cwd: string | undefined): string {
	if (!cwd || !isAbsolute(cwd) || physical(cwd) !== physical(dir)) throw new Error(`The main joined in ${cwd || "an unknown folder"}, expected ${dir}; no request handed over`);
	return cwd;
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
	if (item?.dispatch || o.dispatch || (item && o.converting)) {
		const at = found ? { key: found.key, project: found.item.project } : poolKey(o.dispatch!.cwd);
		const here = o.net.ps.some(p => p.workspace_id === o.workspace && p.cwd && poolKey(p.cwd).key === at.key);
		folder = dispatchFolder(at.project, item?.task.metadata?.cwd ?? o.dispatch?.cwd ?? item?.project, here, o.checkout, o.project);
	} else if (o.project !== undefined) throw new OpenLimitError("project selects a checkout only for a local tower dispatch");
	const session = fork?.id ?? adopted?.session, prior = session ? readTopic(topicsDir(o.stateDir), session) : undefined;
	const proposed = fork?.topic ?? prior;
	return { folder, sender: { name, kind }, ...(prior?.pick && { pick: prior.pick }), ...(proposed ? { proposed: { name: proposed.name, scope: proposed.scope, repos: proposed.repos } } : {}) };
}
