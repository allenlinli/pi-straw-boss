import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

// Only the bytes appended by this resume can tell us whether it did any work. Snapshot its file identity and boundary, not a wall-clock estimate or the last user message (a steer can append another).
export interface ResumeMark { file: string; dev: number; ino: number; size: number; boundary: Buffer }
export function resumeMark(path: unknown): ResumeMark | undefined {
	if (typeof path !== "string" || !path) return;
	try {
		const file = resolve(path), fd = openSync(file, "r");
		try {
			const { dev, ino, size } = fstatSync(fd), boundary = Buffer.alloc(Math.min(64, size));
			if (!size || readSync(fd, boundary, 0, boundary.length, size - boundary.length) !== boundary.length || boundary.at(-1) !== 10) return;
			return { file, dev, ino, size, boundary };
		} finally { closeSync(fd); }
	} catch { return; }
}

export function transcriptError(s: unknown): s is string {
	if (typeof s !== "string") return false;
	if (/\bsession boundary [\w-]+ is absent from the transcript\b|\bno message found with message\.uuid\b|\bno conversation found with session id\b/i.test(s)) return true;
	// Match the object of the provider error, not e.g. “failed to load session credentials” or an expired authentication session.
	return /^(?:error:\s*)?(?:(?:cannot|could not|unable to|failed to) (?:load|read|parse|restore|resume|find|open) (?:the |a |saved |previous )*(?:session(?: file| transcript| history| id)?|transcript(?: file)?)|(?:transcript|session(?: file| history| id| transcript)?) (?:is |was )?(?:missing|not found|invalid|corrupt(?:ed)?|unreadable)|(?:missing|invalid|corrupt(?:ed)?) (?:session (?:file|history|id|transcript)|transcript))(?=$|[:.,;\n]| at | for | with id )/i.test(s);
}

interface Entry { id: string; parentId: string | null; type: string; timestamp?: string; cwd?: string; parentSession?: string; provider?: string; modelId?: string; thinkingLevel?: string; message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string; provider?: string; model?: string; thinkingLevel?: string } }
interface Brief { model?: string; thinking?: string; task?: string; report?: string }
const texts = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c) ? c.flatMap(b => b?.type === "text" && typeof b.text === "string" ? [b.text] : []).join("\n") : "";
function noWork(e: Entry, error: string) {
	const m = e.message;
	if (e.type !== "message" || m?.role === "user" || m?.role === "system") return true;
	// A provider can record the failed request as an empty assistant error. Text, a tool call, thinking or a tool result all mean it began work.
	return m?.role === "assistant" && m.stopReason === "error" && m.errorMessage === error && Array.isArray(m.content) && !m.content.length;
}

/** Only the active branch supplies the handoff, but work on *any* branch since the mark vetoes a second launch. Stream old entries: a long child's tool outputs, images and thinking need not stay in the parent's heap. */
export async function resumeTranscript(mark: ResumeMark, error: string): Promise<(Brief & {cwd: string}) | undefined> {
	const fd = await open(mark.file, "r");
	try {
		const start = await fd.stat(), boundary = Buffer.alloc(mark.boundary.length);
		if (start.dev !== mark.dev || start.ino !== mark.ino || start.size < mark.size || (await fd.read(boundary, 0, boundary.length, mark.size - boundary.length)).bytesRead !== boundary.length || !boundary.equals(mark.boundary)) return;
		const lines = (from: number, until: number) => fd.readLines({start:from, end:until - 1, autoClose:false});
		const tail: Entry[] = [];
		if (start.size > mark.size) for await (const line of lines(mark.size, start.size)) {
			if (!line) continue;
			const e: Entry = JSON.parse(line);
			if (!noWork(e, error)) return;
			tail.push(e);
		}
		const branches = new Map<string, Brief>();
		let header: Entry | undefined, leaf: Brief = {};
		const add = (e: Entry, before: boolean) => {
			const parent = e.parentId ? branches.get(e.parentId) : {};
			if (!e.id || !parent) throw new Error("cannot project session branch");
			leaf = {...parent};
			const m = e.message;
			// Maestro copies a fork's older entries with their original timestamps. Those are the parent's task and reports, not the child's.
			const child = !header?.parentSession || (e.timestamp && header.timestamp && e.timestamp >= header.timestamp);
			if (e.type === "model_change" && e.provider && e.modelId) leaf.model = `${e.provider}/${e.modelId}`;
			if (e.type === "thinking_level_change" && e.thinkingLevel) leaf.thinking = e.thinkingLevel;
			if (m?.role === "assistant") {
				if (m.provider && m.model) leaf.model = `${m.provider}/${m.model}`;
				if (m.thinkingLevel) leaf.thinking = m.thinkingLevel;
				if (child && before && m.stopReason === "stop") leaf.report = texts(m.content).trim() || leaf.report;
			} else if (child && before && m?.role === "user") leaf.task ??= texts(m.content) || undefined;
			branches.set(e.id, leaf);
		};
		for await (const line of lines(0, mark.size)) {
			if (!line) continue;
			const e: Entry = JSON.parse(line);
			if (!header) header = e;
			else add(e, true);
		}
		if (header?.type !== "session" || typeof header.cwd !== "string" || !isAbsolute(header.cwd)) return;
		for (const e of tail) add(e, false);
		const end = await stat(mark.file);
		if (end.dev === mark.dev && end.ino === mark.ino && end.size === start.size && end.mtimeMs === start.mtimeMs) return { ...leaf, cwd:header.cwd };
	} finally { await fd.close(); }
}
