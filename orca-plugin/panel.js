// SB Net, the Orca right-sidebar panel: this machine's pi by project and worktree, with the
// subagents each one dispatched. A click on a verified pi or subagent asks the plugin's worker to
// focus its pane (`net.focus`); the panel itself sends nothing else and types into nothing.
// Plain browser JavaScript, no build step: Orca serves this file as written.

// net.tree's statuses are Straw Boss's, not Orca's agents.list states: `waiting` is sb's idle pane
// (閒置), and only `blocked` needs the person (等你處理). `idle` is accepted as the same thing.
const STATUS = { working: "work", blocked: "wait", waiting: "idle", idle: "idle", done: "done", unknown: "unk" };
const ROLES = new Set(["pi", "worker", "reviewer", "scout"]);
const ICON = { pi: "bot", worker: "wrench", reviewer: "search", scout: "binoculars" };
// What a collapsed row shows of the agents under it: the status that most needs the person first.
const ATTENTION = ["wait", "work", "idle", "unk", "done"];
const MAX_DEPTH = 8;
const RETRY_FIRST_MS = 2000;
const RETRY_MAX_MS = 30000;
const REQUEST_TIMEOUT_MS = 10000;

const TEXT = {
	"zh-TW": {
		status: { work: "執行中", wait: "等你處理", done: "已完成", idle: "閒置", unk: "無法核對" },
		unknown: "狀態不明",
		role: { pi: "pi", worker: "實作子代理", reviewer: "審查子代理", scout: "偵查子代理" },
		summary: (pi, sub) => `${pi} 個 pi · ${sub} 個子代理`,
		offline: "連不上 Straw Boss",
		since: (time) => `顯示 ${time} 的狀態，恢復後自動更新`,
		recover: "恢復後自動更新",
		emptyTitle: "還沒有本機 pi",
		emptyBody: ["在 Orca 的終端啟動 pi 後，", "它和它派出的子代理會列在這裡。"],
		withheld: "重啟後無法確認窗格，子代理暫不列出",
		disabled: "目前無法切換",
		sep: "，",
	},
	en: {
		status: { work: "Working", wait: "Needs you", done: "Done", idle: "Idle", unk: "Unverified" },
		unknown: "Unknown",
		role: { pi: "pi", worker: "worker", reviewer: "reviewer", scout: "scout" },
		summary: (pi, sub) => `${pi} pi · ${sub} subagent${sub === 1 ? "" : "s"}`,
		offline: "Can't reach Straw Boss",
		since: (time) => `Showing the state at ${time}; updates when it's back`,
		recover: "Updates when it's back",
		emptyTitle: "No local pi yet",
		emptyBody: ["Start pi in an Orca terminal;", "it and the subagents it dispatches show up here."],
		withheld: "Pane unconfirmed after restart; subagents hidden",
		disabled: "can't switch now",
		sep: ", ",
	},
};

export const langOf = (locale) => (/^zh\b/i.test(String(locale ?? "")) ? "zh-TW" : "en");

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const named = (v) => isObj(v) && typeof v.id === "string" && v.id !== "" && typeof v.name === "string";

// Keeps the first of each id, so one key never names two rows.
const unique = (list, seen) => (Array.isArray(list) ? list : []).filter((v) => named(v) && !seen.has(v.id) && seen.add(v.id));

function agentsOf(list, depth, seen) {
	if (depth > MAX_DEPTH) return [];
	return unique(list, seen).map((a) => ({
		id: a.id,
		name: a.name,
		role: ROLES.has(a.role) ? a.role : null,
		status: Object.hasOwn(STATUS, a.status) ? STATUS[a.status] : "unk",
		verified: a.verified === true,
		withheld: a.withheld === true,
		children: agentsOf(a.children, depth + 1, seen),
	}));
}

// The worker's answer, keeping only the fields the panel draws; null when it is not a tree.
export function parseTree(out) {
	if (!isObj(out) || !Array.isArray(out.projects)) return null;
	const agents = new Set();
	return {
		offline: out.offline === true,
		focused: typeof out.focused === "string" ? out.focused : null,
		projects: unique(out.projects, new Set()).map((p) => ({
			id: p.id,
			name: p.name,
			worktrees: unique(p.worktrees, new Set()).map((w) => ({ id: w.id, name: w.name, agents: agentsOf(w.agents, 0, agents) })),
		})),
	};
}

const keyOf = (...parts) => JSON.stringify(parts);
const hhmm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const worst = (statuses) => ATTENTION.find((s) => statuses.includes(s)) ?? null;

// state: { loaded, projects, focused, stale, at }. collapsed: keys of closed rows.
export function viewOf(state, collapsed, locale) {
	const lang = langOf(locale);
	const t = TEXT[lang];
	const counts = { pi: 0, sub: 0 };

	function agentNode(a, depth, parent) {
		const top = depth === 2;
		const key = keyOf("a", a.id);
		const status = a.verified ? a.status : "unk";
		counts[top ? "pi" : "sub"]++;
		const actionable = a.verified && !state.stale;
		const node = {
			key, kind: "agent", depth, parent, id: a.id, role: a.role, verified: a.verified, icon: ICON[a.role] ?? (top ? "bot" : "wrench"), name: a.name,
			status, actionable, disabled: !actionable, current: actionable && state.focused === a.id, children: [], statuses: [status, ...(!a.verified ? ["unverified"] : [])],
		};
		if (a.verified) {
			node.children = a.children.map((c) => agentNode(c, depth + 1, key));
		} else if (a.withheld || a.children.length > 0) {
			node.children = [{ key: keyOf("n", a.id), kind: "note", depth: depth + 1, parent: key, name: t.withheld, children: [], statuses: [] }];
			node.noteOnly = true;
		}
		for (const c of node.children) node.statuses.push(...c.statuses);
		return node;
	}

	const nodes = state.projects.map((p) => {
		const pk = keyOf("p", p.id);
		const children = p.worktrees.map((w) => {
			const wk = keyOf("w", p.id, w.id);
			const kids = w.agents.map((a) => agentNode(a, 2, wk));
			return { key: wk, kind: "worktree", depth: 1, parent: pk, icon: "branch", name: w.name, children: kids, statuses: kids.flatMap((k) => k.statuses) };
		});
		return { key: pk, kind: "project", depth: 0, parent: null, icon: "folder", name: p.name, children, statuses: children.flatMap((c) => c.statuses) };
	});

	const rows = [];
	(function flatten(list) {
		for (const n of list) {
			const openable = n.children.length > 0 && !n.noteOnly;
			const expanded = openable ? !collapsed.has(n.key) : null;
			const status = n.kind === "agent" ? n.status : null;
			const rollup = expanded === false && n.kind !== "agent" ? worst(n.statuses) : null;
			// A verified agent whose state sb does not know is not "unverified": it keeps the dashed dot only.
			const statusText = status ? (status === "unk" && n.verified ? t.unknown : t.status[status]) : null;
			const shownStatus = statusText ?? (rollup === "unk" && !n.statuses.includes("unverified") ? t.unknown : rollup ? t.status[rollup] : null);
			const extra = n.kind === "agent" && n.disabled ? [t.disabled] : [];
			const parts = [n.name, ...(n.role && n.role !== "pi" ? [t.role[n.role]] : []), ...(shownStatus ? [shownStatus] : []), ...extra];
			rows.push({
				key: n.key, kind: n.kind, depth: n.depth, parent: n.parent, ...(n.id !== undefined ? { id: n.id } : {}),
				icon: n.icon ?? null, name: n.name, status, statusText, rollup, expanded,
				current: n.current === true, disabled: n.disabled === true, actionable: n.actionable === true,
				label: parts.join(t.sep), title: shownStatus ? `${n.name} · ${shownStatus}` : n.name, guides: [],
			});
			if (expanded !== false) flatten(n.children);
		}
	})(nodes);
	// Indent guides: one per ancestor; true where this row is the last of that ancestor's subtree.
	rows.forEach((r, i) => {
		const next = rows[i + 1];
		for (let d = 0; d < r.depth; d++) r.guides.push(!next || next.depth <= d);
	});

	const none = counts.pi === 0;
	return {
		lang,
		summary: state.loaded && !state.stale && !none ? t.summary(counts.pi, counts.sub) : null,
		notice: state.stale ? { title: t.offline, detail: state.at === null ? t.recover : t.since(hhmm(state.at)) } : null,
		empty: state.loaded && !state.stale && none ? { title: t.emptyTitle, body: [...t.emptyBody] } : null,
		rows: state.stale || !none ? rows : [],
	};
}

// The tree's keyboard: the row to focus, open or close, or act on, or null when the key does nothing.
export function navigate(rows, from, key) {
	const list = rows.filter((r) => r.kind !== "note");
	if (list.length === 0) return null;
	const i = list.findIndex((r) => r.key === from);
	if (i < 0) return ["ArrowDown", "ArrowUp", "Home", "End"].includes(key) ? { focus: list[key === "End" || key === "ArrowUp" ? list.length - 1 : 0].key } : null;
	const r = list[i];
	switch (key) {
		case "ArrowDown": return i + 1 < list.length ? { focus: list[i + 1].key } : null;
		case "ArrowUp": return i > 0 ? { focus: list[i - 1].key } : null;
		case "Home": return { focus: list[0].key };
		case "End": return { focus: list[list.length - 1].key };
		case "ArrowRight":
			if (r.expanded === false) return { toggle: r.key };
			if (r.expanded === true && list[i + 1]?.parent === r.key) return { focus: list[i + 1].key };
			return null;
		case "ArrowLeft":
			if (r.expanded === true) return { toggle: r.key };
			return r.parent ? { focus: r.parent } : null;
		case "Enter":
		case " ":
			if (r.kind === "agent") return r.actionable ? { activate: r.key } : null;
			return r.expanded === null ? null : { toggle: r.key };
		default: return null;
	}
}

// The panel's state and its talk with the worker. deps: request, on, locale, now, setTimer,
// clearTimer, onView. Requests for the tree go one at a time, so answers apply in order.
export function createNet(deps) {
	let state = { loaded: false, projects: [], focused: null, stale: false, at: null };
	const collapsed = new Set();
	let view = viewOf(state, collapsed, deps.locale);
	let inFlight = false;
	let again = false;
	let disposed = false;
	let retry = null;
	let backoff = 0;
	let focusSeq = 0;
	let unsubscribe = null;

	const draw = () => {
		view = viewOf(state, collapsed, deps.locale);
		if (!disposed) deps.onView(view);
	};
	const cancelRetry = () => {
		if (retry !== null) deps.clearTimer(retry);
		retry = null;
	};

	async function refresh() {
		if (disposed) return;
		if (inFlight) { again = true; return; }
		inFlight = true;
		again = false;
		let tree = null, refreshMs;
		try {
			const answer = await deps.request("net.tree", {});
			tree = parseTree(answer);
			refreshMs = answer?.refreshMs;
		} catch {
			tree = null;
		}
		inFlight = false;
		if (disposed) return;
		if (tree && !tree.offline) {
			state = { loaded: true, projects: tree.projects, focused: tree.focused, stale: false, at: deps.now() };
			cancelRetry();
			backoff = 0;
			// The frame owns the heartbeat: hidden panels close and idle workers can restart.
			if (!again && Number.isFinite(refreshMs)) retry = deps.setTimer(() => { retry = null; void refresh(); }, Math.max(100, refreshMs));
		} else {
			// Keep the last tree the panel saw; the worker's own copy only when the panel has none.
			const projects = state.at === null && tree ? tree.projects : state.projects;
			state = { ...state, loaded: true, projects, focused: null, stale: true };
			if (!again) {
				cancelRetry();
				backoff = backoff === 0 ? RETRY_FIRST_MS : Math.min(backoff * 2, RETRY_MAX_MS);
				retry = deps.setTimer(() => { retry = null; void refresh(); }, backoff);
			}
		}
		draw();
		if (again) void refresh();
	}

	return {
		start() {
			const off = deps.on("net.changed", () => { void refresh(); });
			unsubscribe = typeof off === "function" ? off : off && typeof off.dispose === "function" ? () => off.dispose() : null;
			draw();
			void refresh();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			cancelRetry();
			unsubscribe?.();
			unsubscribe = null;
		},
		toggle(key) {
			if (collapsed.has(key)) collapsed.delete(key);
			else collapsed.add(key);
			draw();
		},
		activate(key) {
			const r = view.rows.find((x) => x.key === key);
			if (disposed || !r || r.kind !== "agent" || !r.actionable) return false;
			const seq = ++focusSeq;
			const after = () => { if (!disposed && seq === focusSeq) void refresh(); };
			let answer;
			try {
				answer = Promise.resolve(deps.request("net.focus", { id: r.id }));
			} catch (error) {
				answer = Promise.reject(error);
			}
			answer.then(after, after);
			return true;
		},
		view: () => view,
	};
}

// ---- the page ------------------------------------------------------------------------------------

const SVG = "http://www.w3.org/2000/svg";

function el(doc, tag, cls, text) {
	const e = doc.createElement(tag);
	if (cls) e.setAttribute("class", cls);
	if (text !== undefined) e.textContent = text;
	return e;
}

function icon(doc, name, cls, size) {
	const s = doc.createElementNS(SVG, "svg");
	s.setAttribute("class", cls);
	s.setAttribute("width", String(size));
	s.setAttribute("height", String(size));
	s.setAttribute("aria-hidden", "true");
	const u = doc.createElementNS(SVG, "use");
	u.setAttribute("href", `#i-${name}`);
	s.append(u);
	return s;
}

function dot(doc, status) {
	const s = doc.createElementNS(SVG, "svg");
	s.setAttribute("class", `dot s-${status}`);
	s.setAttribute("viewBox", "0 0 16 16");
	s.setAttribute("width", "16");
	s.setAttribute("height", "16");
	s.setAttribute("aria-hidden", "true");
	const c = (r, cls) => {
		const e = doc.createElementNS(SVG, "circle");
		e.setAttribute("cx", "8");
		e.setAttribute("cy", "8");
		e.setAttribute("r", String(r));
		e.setAttribute("class", cls);
		s.append(e);
	};
	c(3.5, "core");
	if (status === "wait") c(6, "halo");
	return s;
}

function hasClass(node, cls) {
	const c = node.getAttribute?.("class");
	return typeof c === "string" && c.split(" ").includes(cls);
}

// Draws the view into #app and wires clicks and keys. env: doc, orca, now, setTimer, clearTimer.
export function mount(env) {
	const { doc, orca } = env;
	const root = doc.getElementById("app");
	const locale = orca.locale || env.language || "en";
	doc.documentElement.setAttribute("lang", langOf(locale));
	let view = null;
	let focusKey = null;
	let rowEls = new Map();
	let lastParents = new Map();
	let notes = 0;

	const net = createNet({
		request: (name, input) => orca.plugin.request(name, input, { timeoutMs: REQUEST_TIMEOUT_MS }),
		on: (event, handler) => orca.plugin.on(event, handler),
		locale,
		now: env.now,
		setTimer: env.setTimer,
		clearTimer: env.clearTimer,
		onView: (v) => { view = v; draw(); },
	});

	function rowEl(r, tabbable) {
		const e = el(doc, "div", `row k-${r.kind}${r.current ? " cur" : ""}${r.disabled ? " off" : ""}${r.actionable || r.expanded !== null ? " live" : ""}`);
		e.style.setProperty("--d", String(r.depth));
		if (r.kind === "note") {
			e.setAttribute("role", "none");
			e.setAttribute("id", `sbnet-note-${++notes}`);
			for (const [g, last] of r.guides.entries()) { const s = el(doc, "span", `guide${last ? " last" : ""}`); s.style.setProperty("--g", String(g)); e.append(s); }
			e.append(el(doc, "span", "notetext", r.name));
			return e;
		}
		e.setAttribute("role", "treeitem");
		e.setAttribute("data-key", r.key);
		e.setAttribute("aria-level", String(r.depth + 1));
		e.setAttribute("aria-label", r.label);
		e.setAttribute("title", r.title);
		e.setAttribute("tabindex", tabbable ? "0" : "-1");
		if (r.expanded !== null) e.setAttribute("aria-expanded", String(r.expanded));
		if (r.current) e.setAttribute("aria-current", "true");
		if (r.disabled) e.setAttribute("aria-disabled", "true");
		for (const [g, last] of r.guides.entries()) { const s = el(doc, "span", `guide${last ? " last" : ""}`); s.style.setProperty("--g", String(g)); e.append(s); }
		const chev = el(doc, "span", "chev");
		if (r.expanded !== null) chev.append(icon(doc, r.expanded ? "chev-down" : "chev-right", "ic", 12));
		e.append(chev, icon(doc, r.icon, "ic kind", 16), el(doc, "span", "name", r.name));
		if (r.status) {
			const st = el(doc, "span", "st");
			st.append(dot(doc, r.status), el(doc, "span", `label s-${r.status}`, r.statusText));
			e.append(st);
		} else if (r.rollup) {
			const st = el(doc, "span", "st roll");
			st.append(dot(doc, r.rollup));
			e.append(st);
		}
		return e;
	}

	function draw() {
		const active = doc.activeElement;
		const hadFocus = active ? [...rowEls.values()].includes(active) : false;
		const parts = [];
		const head = el(doc, "header", "head");
		head.append(el(doc, "span", "title", "SB NET"));
		if (view.summary) head.append(el(doc, "span", "summary", view.summary));
		parts.push(head);
		if (view.notice) {
			const box = el(doc, "div", "notice");
			box.setAttribute("role", "status");
			const text = el(doc, "div", "ntext");
			text.append(el(doc, "div", "ntitle", view.notice.title), el(doc, "div", "ndetail", view.notice.detail));
			box.append(icon(doc, "warn", "ic warn", 16), text);
			parts.push(box);
		}
		if (view.empty) {
			const box = el(doc, "div", "empty");
			box.append(icon(doc, "network", "ic", 32), el(doc, "div", "etitle", view.empty.title));
			for (const line of view.empty.body) box.append(el(doc, "div", "ebody", line));
			parts.push(box);
		}
		const live = view.rows.filter((r) => r.kind !== "note");
		// Keep focus on the same row; when it is gone, on its nearest shown ancestor.
		const byKey = new Map(view.rows.map((r) => [r.key, r]));
		let want = focusKey;
		while (want !== null && (!byKey.has(want) || byKey.get(want).kind === "note")) want = lastParents.get(want) ?? null;
		if (want === null && live.length) want = live[0].key;
		focusKey = want;
		rowEls = new Map();
		if (view.rows.length) {
			const tree = el(doc, "div", "tree");
			tree.setAttribute("role", "tree");
			tree.setAttribute("aria-label", "SB Net");
			let prev = null;
			for (const r of view.rows) {
				const e = rowEl(r, r.key === focusKey);
				if (r.kind === "note" && prev) prev.setAttribute("aria-describedby", e.getAttribute("id"));
				else rowEls.set(r.key, e);
				if (r.kind !== "note") prev = e;
				tree.append(e);
			}
			parts.push(tree);
		}
		lastParents = new Map(view.rows.map((r) => [r.key, r.parent]));
		root.replaceChildren(...parts);
		// Only while the frame has focus: after a click the pane Orca focused must keep the keyboard.
		if (hadFocus && focusKey !== null && (typeof doc.hasFocus !== "function" || doc.hasFocus())) rowEls.get(focusKey)?.focus();
	}

	function rowOf(target) {
		let chev = false;
		for (let n = target; n && n !== root; n = n.parentNode) {
			if (hasClass(n, "chev")) chev = true;
			const key = n.getAttribute?.("data-key");
			if (key) return { key, chev };
		}
		return null;
	}

	function setFocusKey(key) {
		focusKey = key;
		for (const [k, e] of rowEls) e.setAttribute("tabindex", k === key ? "0" : "-1");
	}

	function apply(step) {
		if (!step) return false;
		if (step.focus !== undefined) {
			setFocusKey(step.focus);
			rowEls.get(focusKey)?.focus();
		}
		if (step.toggle !== undefined) { setFocusKey(step.toggle); net.toggle(step.toggle); rowEls.get(focusKey)?.focus(); }
		if (step.activate !== undefined) { setFocusKey(step.activate); net.activate(step.activate); }
		return true;
	}

	const onClick = (e) => {
		const hit = rowOf(e.target);
		if (!hit || !view) return;
		const r = view.rows.find((x) => x.key === hit.key);
		if (!r) return;
		setFocusKey(r.key);
		if (r.expanded !== null && (hit.chev || r.kind !== "agent")) net.toggle(r.key);
		else if (r.kind === "agent") net.activate(r.key);
	};
	const onKey = (e) => {
		const hit = rowOf(e.target);
		if (!hit || !view) return;
		if (apply(navigate(view.rows, hit.key, e.key))) e.preventDefault();
	};
	root.addEventListener("click", onClick);
	root.addEventListener("keydown", onKey);
	net.start();
	return {
		dispose() {
			net.dispose();
			root.removeEventListener("click", onClick);
			root.removeEventListener("keydown", onKey);
		},
	};
}

if (typeof window !== "undefined" && typeof document !== "undefined" && window.orca?.plugin) {
	const panel = mount({
		doc: document,
		orca: window.orca,
		language: typeof navigator !== "undefined" ? navigator.language : undefined,
		now: () => Date.now(),
		setTimer: (fn, ms) => setTimeout(fn, ms),
		clearTimer: (id) => clearTimeout(id),
	});
	window.addEventListener("pagehide", () => panel.dispose(), { once: true });
}
