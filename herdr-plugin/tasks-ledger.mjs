// The disk branch is the last complete entry and its ancestors, as in Pi's
// reload and pi-todo-ledger's read-only session-tail reader. Never parse a
// conversation record's payload; keep its topology only.
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { TODO_DELTA, TODO_V1, ledgerOfBranch } from "./ledger-replay.mjs";

const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const SCAN = 4 * 1024 * 1024, RECORD = 8 * 1024 * 1024, MAX_ENTRIES = 100_000, HEADER = 4096, CHECK = 64;
const FIELDS = new Set(["type", "id", "parentId", "customType", "name"]);
const isId = x => typeof x === "string" && x.length > 0 && x.length <= 128;
export const validSession = id => typeof id === "string" && UUID.test(id);
export function sessionId(file) {
	const id = typeof file === "string" ? /_([^_]+)\.jsonl$/.exec(file.split(/[\\/]/).at(-1))?.[1] : undefined;
	return validSession(id) ? id : undefined;
}

const under = (root, file) => {
	const rel = relative(root, file);
	return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const expand = path => resolve(path.replace(/^~(?=$|[\\/])/, homedir()));
export const agentDirOf = (env = process.env) => expand(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
export async function trustedSession(file, env = process.env) {
	const id = sessionId(file);
	if (!id || !isAbsolute(file)) return undefined;
	const roots = [join(agentDirOf(env), "sessions"), ...(env.PI_CODING_AGENT_SESSION_DIR ? [expand(env.PI_CODING_AGENT_SESSION_DIR)] : [])];
	try {
		for (const root of roots) {
			if (!under(root, file)) continue;
			const [directory, path] = await Promise.all([realpath(root), realpath(file)]);
			if (under(directory, path) && sessionId(path) === id) return { path, directory, id };
		}
	} catch { /* The session file may not yet exist; never scan other sessions. */ }
}

// Extract only the top-level fields that form Pi's branch or saved display name.
// Walk past strings/containers without decoding them, so a nested id in a message
// or custom entry cannot be mistaken for that record's own id.
function topology(line) {
	const values = Object.create(null);
	let depth = 0, key, expectKey = true;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (c === '"') {
			let end = i + 1;
			for (; end < line.length && line[end] !== '"'; end++) if (line[end] === "\\") end++;
			if (end >= line.length) return undefined;
			if (depth === 1) {
				if (expectKey) { key = line.slice(i + 1, end); expectKey = false; }
				else if (FIELDS.has(key)) { values[key] = JSON.parse(line.slice(i, end + 1)); key = undefined; }
			}
			i = end;
		} else if (c === "{" || c === "[") depth++;
		else if (c === "}" || c === "]") depth--;
		else if (depth === 1 && c === ",") { expectKey = true; key = undefined; }
		else if (depth === 1 && c === "n" && key === "parentId" && line.startsWith("null", i)) values.parentId = null;
	}
	return depth === 0 && line.trimEnd().endsWith("}") && typeof values.type === "string" && isId(values.id) ? values : undefined;
}

function lineEntry(line) {
	try {
		const e = topology(line);
		if (!e || (e.type !== "session" && e.parentId !== null && !isId(e.parentId))) return undefined;
		if (e.type === "custom" && (e.customType === TODO_V1 || e.customType === TODO_DELTA)) {
			const { data } = JSON.parse(line);
			return { ...e, data };
		}
		return e;
	} catch { return undefined; }
}

function branch(state) {
	const entries = [], seen = new Set();
	let name;
	for (let next = state.last; next !== null;) {
		const e = state.entries.get(next);
		if (!e || seen.has(next)) return undefined;
		seen.add(next);
		if (e.type === "custom" && (e.customType === TODO_V1 || e.customType === TODO_DELTA)) entries.push(e);
		else if (e.type === "session_info" && name === undefined) name = e.name;
		next = e.parentId;
	}
	return { name, snapshot: ledgerOfBranch(entries.reverse()) };
}

function scan(state, chunk) {
	const bytes = state.tail.length ? Buffer.concat([state.tail, chunk]) : chunk;
	let start = 0;
	for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
		const len = end - start;
		if (len > RECORD || state.entries.size >= MAX_ENTRIES) return void (state.overLimit = true);
		const entry = lineEntry(bytes.toString("utf8", start, end));
		start = end + 1;
		if (entry && entry.type !== "session") {
			if (state.entries.has(entry.id)) return void (state.overLimit = true);
			state.entries.set(entry.id, entry);
			state.last = entry.id;
		}
	}
	state.tail = bytes.subarray(start);
	if (state.tail.length > RECORD) state.overLimit = true;
}

const empty = ({ path, id }, stat, offset) => ({ path, id, stat, entries: new Map(), last: null, offset, tail: Buffer.alloc(0), check: Buffer.alloc(0) });
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
async function bytesAt(handle, count, position) {
	const bytes = Buffer.alloc(count);
	const { bytesRead } = await handle.read(bytes, 0, count, position);
	return bytes.subarray(0, bytesRead);
}

/** One file per panel. Spend at most SCAN bytes per look; only parse a complete record. */
export function createSavedReader() {
	let state;
	return async session => {
		if (!session) { state = undefined; return undefined; }
		let file;
		try {
			const { path, directory, id } = session;
			const statBefore = await lstat(path);
			if (!statBefore.isFile()) return undefined;
			file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
			const stat = await file.stat();
			if (!stat.isFile() || !sameFile(statBefore, stat) || !under(directory, await realpath(path))) return undefined;
			const current = state?.path === path && state.id === id && sameFile(state.stat, stat);
			const unchanged = current && state.stat.size === stat.size && state.stat.mtimeMs === stat.mtimeMs && state.stat.ctimeMs === stat.ctimeMs;
			if (unchanged && (state.offset === stat.size || state.overLimit)) return state.result;
			const grew = current && stat.size > state.stat.size && (await bytesAt(file, state.check.length, state.offset - state.check.length)).equals(state.check);
			if (!unchanged && !grew) {
				state = undefined;
				const start = await bytesAt(file, Math.min(HEADER, stat.size), 0), nl = start.indexOf(10);
				const head = nl >= 0 ? lineEntry(start.toString("utf8", 0, nl)) : undefined;
				if (head?.type !== "session" || head.id !== id) return undefined;
				state = empty(session, stat, nl + 1);
			}
			state.stat = stat;
			if (state.overLimit) return undefined;
			const chunk = await bytesAt(file, Math.min(SCAN, stat.size - state.offset), state.offset);
			state.offset += chunk.length;
			scan(state, chunk);
			const length = Math.min(CHECK, state.offset);
			state.check = await bytesAt(file, length, state.offset - length);
			state.result = state.offset === stat.size && !state.overLimit ? branch(state) : undefined;
			return state.result;
		} catch {
			state = undefined;
			return undefined;
		} finally {
			await file?.close().catch(() => {});
		}
	};
}
