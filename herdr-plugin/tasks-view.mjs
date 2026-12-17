// Saved Pi tasks, read-only; no Pi or npm runtime imports.
import { constants, realpathSync, watch } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { fileURLToPath } from "node:url";
import { originProbe } from "./tasks.mjs";
import { agentDirOf, createSavedReader, trustedSession, validSession } from "./tasks-ledger.mjs";

const REFRESH_MS = 1500;
const clean = value => typeof value === "string" ? value.replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : "";
const list = value => Array.isArray(value) ? value : [];

// Capacity is a lossy, role-gated view. Only use the board's topic when the
// saved branch supplies none, never source tasks or activity from this file.
export async function capacityTopic(id, dir = agentDirOf()) {
	if (!validSession(id)) return "";
	let file;
	try {
		const path = join(await realpath(dir), "straw-boss", "capacity", `${id}.json`);
		if (await realpath(path) !== path) return "";
		file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return "";
		const bytes = Buffer.alloc(stat.size), { bytesRead } = await file.read(bytes);
		const data = JSON.parse(bytes.toString("utf8", 0, bytesRead));
		return data?.v === 1 && data.session === id ? clean(data.line?.who) : "";
	} catch { return ""; }
	finally { await file?.close().catch(() => {}); }
}

const untilText = (value, now) => {
	if (typeof value === "string" && Date.parse(value) > now) return `Until ${clean(value)}`;
	if (typeof value === "number" && value > now) return value < 8.64e15 ? `Until ${new Date(value).toISOString()}` : "Waiting";
	return "";
};

export function taskModel(saved, now = Date.now(), topic = "") {
	if (!saved) return { state: "unavailable", goal: "", activity: "", count: undefined, rows: [] };
	const goal = clean(saved.name ?? topic), tasks = list(saved.snapshot?.tasks).filter(t => t.status !== "deleted");
	const title = t => clean(t.subject) || `Todo #${t.id}`;
	const open = new Map(tasks.filter(t => t.status !== "completed").map(t => [t.id, title(t)]));
	const active = tasks.find(t => t.status === "in_progress"), activity = active ? clean(active.activeForm) || title(active) : "";
	const rows = tasks.map(t => {
		const done = t.status === "completed";
		const after = [...new Set(list(t.blockedBy))].filter(id => id !== t.id && open.has(id)).map(id => open.get(id));
		const wait = clean(t.metadata?.waitsOn) || untilText(t.metadata?.until, now);
		const blocker = done ? "" : [wait, after.length ? `After ${after.join(", ")}` : ""].filter(Boolean).join("; ");
		const state = done ? "done" : blocker ? "blocked" : t.status === "in_progress" ? "active" : "pending";
		return { id: t.id, title: title(t), state, blocker, owner: clean(t.owner) };
	});
	const count = tasks.length ? { done: tasks.length - open.size, total: tasks.length } : undefined;
	const rank = { active: 0, pending: 1, blocked: 2, done: 3 };
	rows.sort((a, b) => rank[a.state] - rank[b.state]);
	return { state: !count ? "empty" : open.size ? "tasks" : "finished", goal, activity, count, rows };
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
	const title = model.goal ? `Goal: ${model.goal}` : "Saved Pi tasks";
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
	const input = process.stdin, output = process.stdout, saved = createSavedReader();
	let session, reported, fileWatch, watched, poll, refreshPending = false, reading = false, looking = false, stopped = false;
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
				const forSession = session, data = await saved(forSession);
				const topic = data && data.name === undefined ? await capacityTopic(forSession.id) : "";
				if (stopped || session !== forSession) continue;
				const next = taskModel(data, Date.now(), topic);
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
			// A directory watch sees both appends and replacements of the journal.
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
			if (origin.file !== reported) {
				reported = origin.file;
				session = undefined;
				model = taskModel();
				offset = undefined;
				draw();
			}
			const next = await trustedSession(reported);
			if (stopped) return;
			if (next?.path !== session?.path) session = next;
			watchFile(session?.path);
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
		await run(originProbe(process.env));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
