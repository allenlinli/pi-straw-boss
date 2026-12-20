import { randomUUID } from "node:crypto";
import { leases } from "./leases.mjs";

const text = value => typeof value === "string" && value.trim();
const label = (value, fallback) => text(value) && value.length <= 128 && !/[\\/\p{C}]/u.test(value) ? value : fallback;
const childLabel = value => text(value) && /^[\p{L}\p{M}\p{N}_. '’-]{1,64}$/u.test(value) ? value : "pi";
const status = state => state === "waiting" ? "blocked" : ["working", "idle", "done", "blocked"].includes(state) ? state : "unknown";
const key = (...parts) => JSON.stringify(parts);

function unique(map, id, value) {
	if (text(id)) map.set(id, map.has(id) ? null : value);
}
function complete(result, field) {
	if (result.truncated !== false || !Array.isArray(result[field])) throw new Error("Incomplete inventory");
	return result[field];
}

function matches(space, worktreeId) {
	return space && (space.raw === worktreeId || space.legacy === worktreeId);
}

export async function inventory(call) {
	const [projects, workspaces] = await Promise.all([call("project.list", {}), call("workspace.list", {})]);
	const byProject = new Map(), byWorkspace = new Map(), byRaw = new Map();
	for (const p of complete(projects, "projects")) unique(byProject, p.id, p);
	for (const w of complete(workspaces, "workspaces")) {
		unique(byWorkspace, w.id, w);
		const p = byProject.get(w.projectId);
		if (p?.hostId !== "local") continue;
		const folder = w.kind === "folder" && p.kind === "folder";
		if (w.hostId !== "local" && !(folder && w.hostId === null)) continue;
		if (!folder && (w.kind !== "worktree" || p.kind !== "git")) continue;
		// Reserve the legacy key even on path disagreement: two folder rows cannot share it.
		const legacy = folder ? `folder:${p.id}` : null;
		const raw = `${p.id}::${w.path}`;
		const space = { p, w, raw, legacy };
		if (folder) unique(byRaw, legacy, space);
		if (text(w.path) && (!folder || p.path === w.path)) unique(byRaw, raw, space);
	}
	const spaces = [];
	for (const [raw, s] of byRaw) {
		if (s?.raw !== raw || byWorkspace.get(s.w.id) !== s.w) continue;
		if (!s.legacy || byRaw.get(s.legacy) === s) spaces.push(s);
	}
	// Keep a bounded number of host requests outstanding even on a large checkout list.
	let next = 0;
	async function collect() {
		while (next < spaces.length) {
			const s = spaces[next++], params = { workspaceId: s.w.id };
			const result = await call("agents.list", params);
			if (result.truncated) throw new Error("Incomplete agents");
			s.agents = result.agents;
			if (s.agents.some(a => a.agent === "pi")) {
				s.terminals = complete(await call("terminal.list", params), "terminals");
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(4, spaces.length) }, collect));
	const terminals = new Map(), agents = new Map();
	for (const s of spaces) {
		for (const t of s.terminals ?? []) unique(terminals, t.id, s);
		for (const a of s.agents) unique(agents, a.terminalId, { s, a });
	}
	const live = new Map();
	for (const [handle, entry] of agents) {
		if (!entry || entry.a.agent !== "pi" || !/^term_[\w-]+$/.test(handle) || terminals.get(handle) !== entry.s) continue;
		const { s, a } = entry;
		live.set(handle, { s, handle, session: key(s.w.id, s.raw, handle, a.sessionId ?? null), status: status(a.state) });
	}
	return live;
}

export function snapshot(live, root, now, previous) {
	const parents = new Map(), children = new Map(), groups = new Map(), ids = new Map(), targets = new Map();
	const id = k => {
		if (!ids.has(k)) ids.set(k, previous.get(k) ?? randomUUID());
		return ids.get(k);
	};
	const records = leases(root, now);
	for (const r of records) {
		unique(parents, r.parent.handle, r);
		for (const child of r.children) unique(children, child.handle, { r, child });
	}
	// Only roots start a traversal. A cycle has no root (or a duplicate incoming claim).
	const seen = new Set();
	function descend(parent, record, depth) {
		if (!record || depth >= 8) return;
		for (const child of record.children) {
			const handle = child.handle, item = live.get(handle), next = parents.get(handle);
			if (seen.has(handle) || children.get(handle)?.r !== record || !matches(item?.s, child.worktreeId)) continue;
			if (item.s === live.get(record.parent.handle)?.s && record.parent.worktreeId !== child.worktreeId) continue;
			if (parents.has(handle) && (!next || next.parent.worktreeId !== child.worktreeId || next.parent.incarnationId !== child.incarnationId)) continue;
			seen.add(handle);
			const childId = id(key(parent.id, record.file, item.session, child.incarnationId));
			const row = { id: childId, name: childLabel(child.name), role: ["worker", "reviewer", "scout"].includes(child.role) ? child.role : null,
				status: item.status, verified: true, children: [] };
			parent.children.push(row);
			targets.set(childId, handle);
			descend(row, next, depth + 1);
		}
	}
	for (const [handle, item] of live) {
		const { s, session, status } = item;
		const r = parents.get(handle);
		// A fresh claim without a matching parent is not a verified dispatch or a new main.
		if (children.has(handle)) continue;
		const verified = !parents.has(handle) || !!r && matches(s, r.parent.worktreeId);
		const identity = key(session, r?.file, r?.parent.incarnationId, verified);
		const row = { id: id(identity), name: "pi", role: "pi", status, verified, children: [] };
		if (verified) targets.set(row.id, handle);
		if (verified) descend(row, r, 0);
		else row.withheld = true;
		if (!groups.has(s.p)) groups.set(s.p, new Map());
		const spaces = groups.get(s.p);
		if (!spaces.has(s)) spaces.set(s, []);
		spaces.get(s).push(row);
	}
	const projects = [...groups].map(([p, spaces]) => ({ id: id(key("project", p.id)), name: label(p.name, "Project"),
		worktrees: [...spaces].map(([s, agents]) => ({ id: id(key("workspace", s.w.id, s.raw)), name: label(s.w.name, "Workspace"), agents })) }));
	const refreshMs = Math.max(100, Math.min(5000, ...records.map(r => r.updatedAt + 30001 - now())));
	return { ids, targets, tree: { projects, focused: null, refreshMs } };
}
