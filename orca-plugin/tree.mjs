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
		if (!folder && (w.kind !== "worktree" || p.kind !== "git" || !text(w.path))) continue;
		const raw = folder ? `folder:${p.id}` : `${p.id}::${w.path}`;
		unique(byRaw, raw, { p, w, raw });
	}
	const spaces = [...byRaw.values()].filter(s => s && byWorkspace.get(s.w.id) === s.w);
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
	const rows = new Map();
	for (const [handle, item] of live) {
		const { s, session, status } = item;
		const r = parents.get(handle);
		// A fresh claim without a matching parent is not a verified dispatch or a new main.
		if (children.has(handle)) continue;
		const verified = !parents.has(handle) || !!r && r.parent.worktreeId === s.raw;
		const identity = key(session, r?.file, r?.parent.incarnationId, verified);
		const row = { id: id(identity), name: "pi", role: "pi", status, verified, children: [] };
		if (verified) targets.set(row.id, handle);
		rows.set(handle, row);
		if (!groups.has(s.p)) groups.set(s.p, new Map());
		const spaces = groups.get(s.p);
		if (!spaces.has(s)) spaces.set(s, []);
		spaces.get(s).push(row);
	}
	for (const [handle, edge] of children) {
		if (!edge || parents.has(handle)) continue;
		const { r, child } = edge, parent = rows.get(r.parent.handle), item = live.get(handle);
		if (!parent?.verified || parents.get(r.parent.handle) !== r || item?.s.raw !== child.worktreeId) continue;
		const childId = id(key(parent.id, item.session, child.incarnationId));
		parent.children.push({ id: childId, name: childLabel(child.name), role: ["worker", "reviewer", "scout"].includes(child.role) ? child.role : null,
			status: item.status, verified: true, children: [] });
		targets.set(childId, handle);
	}
	const projects = [...groups].map(([p, spaces]) => ({ id: id(key("project", p.id)), name: label(p.name, "Project"),
		worktrees: [...spaces].map(([s, agents]) => ({ id: id(key("workspace", s.w.id, s.raw)), name: label(s.w.name, "Workspace"), agents })) }));
	const refreshMs = Math.max(100, Math.min(5000, ...records.map(r => r.updatedAt + 30001 - now())));
	return { ids, targets, tree: { projects, focused: null, refreshMs } };
}
