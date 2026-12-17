// A read-only view of capfill.ts's per-session capacity file, with no Pi or npm imports.
import { realpathSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { fileURLToPath } from "node:url";
import { originProbe } from "./tasks.mjs";

const SESSION = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const REFRESH_MS = 1500;
const clean = value => typeof value === "string" ? value.replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : "";
const list = value => Array.isArray(value) ? value : [];
const idOf = value => Number.isSafeInteger(value) && value > 0;
const index = (value, key = "id") => new Map(list(value).filter(row => idOf(row?.[key])).map(row => [row[key], row]));

export function sessionId(file) {
	if (typeof file !== "string") return undefined;
	const match = file.split(/[\\/]/).at(-1)?.match(/_([^_]+)\.jsonl$/);
	return match && SESSION.test(match[1]) ? match[1] : undefined;
}

export function capacityPath(session, agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")) {
	return typeof session === "string" && SESSION.test(session) ? join(agentDir, "straw-boss", "capacity", `${session}.json`) : undefined;
}

export function parseCapacity(raw, session) {
	try {
		const data = JSON.parse(raw);
		// Even one accidentally misnamed file must not display another session's tasks.
		return typeof session === "string" && SESSION.test(session) && data?.v === 1 && data.session === session ? data : undefined;
	} catch {
		return undefined;
	}
}

export async function readCapacity(session, agentDir) {
	const file = capacityPath(session, agentDir);
	return file ? parseCapacity(await readFile(file, "utf8").catch(() => ""), session) : undefined;
}

const untilText = (value, now) => {
	if (typeof value === "string" && Date.parse(value) > now) return `Until ${clean(value)}`;
	if (typeof value === "number" && value > now) return value < 8.64e15 ? `Until ${new Date(value).toISOString()}` : "Waiting";
	return "";
};

export function taskModel(data, now = Date.now()) {
	if (!data) return { state: "unavailable", goal: "", activity: "", count: undefined, rows: [] };
	const line = data.line, goal = clean(line?.who), activity = clean(line?.now);
	const nodes = index(line?.plan?.nodes), todos = index(data.todos), doing = index(data.doing, "todo"), waits = index(data.waits);
	const names = new Map([...todos, ...nodes].map(([id, row]) => [id, clean(row.t ?? row.subject)]));
	const rows = [];
	for (const [id, title] of names) {
		const node = nodes.get(id), todo = todos.get(id), job = doing.get(id), wait = waits.get(id);
		// waitTodos is an index of open uid-bearing todos, not evidence that those todos wait.
		const links = list(wait?.links).map(clean).filter(Boolean).join(", ");
		const after = list(node?.after).filter(idOf).map(other => names.get(other) || `#${other}`);
		const blocker = clean(node?.wait?.on) || links || untilText(node?.wait?.until ?? wait?.until ?? todo?.until, now);
		const reason = [blocker, after.length ? `After ${after.join(", ")}` : ""].filter(Boolean).join("; ");
		const state = reason ? "blocked" : node?.status === "in_progress" || job ? "active" : "pending";
		rows.push({ id, title: title || `Todo #${id}`, state, blocker: reason, owner: clean(node?.owner ?? job?.owner) });
	}
	const items = list(line?.items).flatMap(item => clean(item?.t) ? [{ title: clean(item.t), done: item.done === true }] : []);
	// The checklist has no IDs and repeats the plan's open items. Use it for completed
	// titles and, with neither plan nor open-todo records, older capacity files' open titles.
	for (const [i, item] of items.entries()) {
		if (item.done || names.size === 0) rows.push({ id: `item:${i}`, title: item.title, state: item.done ? "done" : "pending", blocker: "", owner: "" });
	}
	const done = rows.filter(row => row.state === "done").length;
	const c = line?.count;
	const count = Number.isSafeInteger(c?.total) && Number.isSafeInteger(c?.done) && c.total > 0 && c.done >= 0 && c.done <= c.total
		? { done: c.done, total: c.total }
		: rows.length ? { done, total: done + Math.max(rows.length - done, idOf(data.open) ? data.open : 0) } : undefined;
	const rank = { active: 0, pending: 1, blocked: 2, done: 3 };
	rows.sort((a, b) => rank[a.state] - rank[b.state]);
	const open = idOf(data.open) || rows.some(row => row.state !== "done");
	const state = count && count.done === count.total && !open ? "finished" : rows.length || count || open ? "tasks" : "empty";
	return { state, goal, activity, count, rows };
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const wide = /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\u1100-\u115f\u3000-\u303f\uff01-\uff60\uffe0-\uffe6]/u;
const widthOf = grapheme => /^(?:\p{Mark})+$/u.test(grapheme) ? 0 : wide.test(grapheme) ? 2 : 1;

function wrap(text, width) {
	const lines = [];
	let line = "", used = 0;
	for (const { segment } of graphemes.segment(text)) {
		const n = widthOf(segment);
		if (n > width) continue;
		if (used + n > width) {
			lines.push(line.trimEnd());
			line = "";
			used = 0;
		}
		if (used || segment !== " ") {
			line += segment;
			used += n;
		}
	}
	if (line || !lines.length) lines.push(line.trimEnd());
	return lines;
}

const glyph = { done: "✓", active: "▶", pending: "○", blocked: "⏸" };

export function renderTasks(model, { columns = 40, height = 16, offset, scroll = 0 } = {}) {
	const width = Math.max(1, columns), count = model.count ? `${model.count.done}/${model.count.total}` : "";
	const summary = model.state === "finished" ? `${count} complete` : model.state === "unavailable" ? "Pi session unavailable" : model.state === "empty" ? "No tasks yet" : "";
	const title = model.goal ? `Goal: ${model.goal}` : "Tasks";
	const suffix = count && !summary && count.length + 2 < width ? `  ${count}` : "";
	const header = [wrap(title, width - suffix.length)[0] + suffix];
	if (summary) header.push(wrap(summary, width)[0]);
	else if (height > 2 && model.activity) header.push(wrap(`Now: ${model.activity}`, width)[0]);
	// Leave at least one row for the list in a small pane.
	if (height === 1 && summary) return { lines: [header[1]], offset: 0, page: 1 };
	const rows = [];
	let active = -1;
	for (const row of model.rows) {
		if (row.state === "active" && active === -1) active = rows.length;
		rows.push(...wrap(`${glyph[row.state]} ${row.title}`, width));
		if (row.blocker || row.owner) rows.push(...wrap([row.blocker, row.owner].filter(Boolean).join(" · "), width));
	}
	if (!rows.length && !summary) rows.push(wrap("Task titles unavailable", width)[0]);
	const room = Math.max(0, height - header.length), needsScroll = rows.length > room, page = Math.max(1, room - Number(needsScroll && room > 1));
	const start = Math.max(0, Math.min(offset === undefined ? Math.max(0, active - page + 1) + scroll : offset + scroll, rows.length - page));
	const lines = [...header, ...rows.slice(start, start + Math.min(room, page))];
	if (needsScroll && room > 1) lines.push(wrap(`${start + 1}–${start + page}/${rows.length}  ↑↓ PgUp/PgDn`, width)[0]);
	return { lines: lines.slice(0, height), offset: start, page };
}

// Changes in activity alone leave manual scroll in place; a changed list or session follows the active row again.
const listKey = model => JSON.stringify([model.state, model.goal, model.count, model.rows]);
const ENTER = "\u001b[?1049h\u001b[?25l", LEAVE = "\u001b[?25h\u001b[?1049l";

async function run(probe) {
	const input = process.stdin, output = process.stdout;
	let session, fileWatch, watched, poll, refreshPending = false, reading = false, looking = false, stopped = false;
	let model = taskModel(), offset, page = 1;
	const draw = (scroll = 0) => {
		if (stopped) return;
		const view = renderTasks(model, { columns: output.columns || 40, height: output.rows || 16, offset, scroll });
		page = view.page;
		// An undefined offset follows the active item after resize until a scroll key is used.
		if (scroll || offset !== undefined) offset = view.offset;
		output.write(`\u001b[H\u001b[2J${view.lines.join("\r\n")}`);
	};
	const resize = () => draw();
	const update = async () => {
		refreshPending = true;
		if (reading || stopped) return;
		reading = true;
		try {
			while (refreshPending && !stopped) {
				refreshPending = false;
				const forSession = session, data = await readCapacity(forSession);
				if (stopped || session !== forSession) continue;
				const next = taskModel(data);
				const changed = listKey(model) !== listKey(next);
				if (changed) offset = undefined;
				if (changed || model.activity !== next.activity) {
					model = next;
					draw();
				}
			}
		} finally { reading = false; }
	};
	const watchFile = file => {
		if (watched === file && fileWatch) return;
		fileWatch?.close();
		fileWatch = undefined;
		watched = file;
		if (!file) return;
		try {
			// The writer renames an atomically written replacement over the old file.
			const watcher = watch(dirname(file), (_, name) => { if (!name || name === basename(file)) void update(); });
			fileWatch = watcher;
			watcher.on("error", () => { watcher.close(); if (fileWatch === watcher) fileWatch = undefined; });
		} catch { /* The periodic read still works if the directory is absent or unwatchable. */ }
	};
	const look = async () => {
		if (looking || stopped) return;
		looking = true;
		try {
			const origin = await probe();
			if (stopped) return;
			if (origin.kind === "gone") return stop(); // The native pane ends when its Node command exits.
			const next = sessionId(origin.file);
			if (next !== session) {
				session = next;
				model = taskModel();
				offset = undefined;
				draw();
			}
			watchFile(capacityPath(session));
			void update();
		} finally { looking = false; }
	};
	const key = (_, { name, ctrl } = {}) => {
		if (ctrl && name === "c") return stop();
		const by = { up: -1, k: -1, down: 1, j: 1, pageup: -page, pagedown: page }[name];
		if (by) draw(by);
	};
	function stop() {
		if (stopped) return;
		stopped = true;
		clearInterval(poll);
		fileWatch?.close();
		output.off("resize", resize);
		input.off("keypress", key);
		if (input.isTTY) input.setRawMode(false);
		input.pause();
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(signal, stop);
		if (output.isTTY) output.write(LEAVE);
	}
	if (output.isTTY) output.write(ENTER);
	if (input.isTTY) {
		emitKeypressEvents(input);
		input.setRawMode(true);
		input.on("keypress", key);
		input.resume();
	}
	output.on("resize", resize);
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);
	poll = setInterval(() => { void look(); }, REFRESH_MS);
	draw();
	try { await look(); }
	catch (error) { stop(); throw error; }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const [id] = process.argv.slice(2);
		if (id && !SESSION.test(id)) throw new Error("Usage: node tasks-view.mjs [Pi session UUID]");
		if (id && !process.stdout.isTTY) console.log(renderTasks(taskModel(await readCapacity(id))).lines.join("\n"));
		else await run(id ? () => ({ kind: "present", file: `_${id}.jsonl` }) : originProbe(process.env));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
