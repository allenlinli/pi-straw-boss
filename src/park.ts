import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileExe } from "./exe.mjs";
import { type CancelResult, type HostChild, hostCancel, hostChildren, markParked, onParkedEnd, unmarkParked } from "./host/park.ts";
import { steerKept } from "./host/result-delivery.ts";
import { artifacts } from "./netdata.ts";
import { todosOfBranch } from "./todo.ts";

// `/boss park` and `/boss unpark` (docs/how-it-works.md#park-and-unpark): the boss relieves a loaded machine by stopping a main's subagents for a while, and starts them again later.
// A park writes the record first (each child's run id, name, session file, folder, worktree, role, todo, and the time) to `straw-boss-park.json` in the session's artifacts folder,
// beside the launch records, so it outlives a /reload and a restart of the main's pi; then it cancels each child through the host's own `subagent_cancel` (host/park.ts), which
// keeps the worktree, the checkout and the commits. The cancelled result says it was parked and starts no turn. An unpark asks the main's model to resume each child with
// `subagent_resume`, its session file and its name, so pi-todo-ledger binds the new run to the same todo by that path, with the owner and the branch binding as they were; the
// child's first message says its monitors and loops are gone. An entry leaves the record when its resume starts; one that fails stays for the next /boss unpark.

export const UNPARK_MESSAGE = "You were parked by the boss to relieve machine load and are now resumed. Your monitors and loops did not survive the park: re-create any you still need, then continue your task from where you stopped.";
export const UNPARK_TYPE = "straw-boss-unpark";
const RECORD = "straw-boss-park.json", GIT_MS = 3000, MAX_LIST = 32;

/** One parked child. `finished`: it had reached its end before the cancel, so an unpark skips it. `asked`: when an unpark asked the model to resume it. */
export interface Parked { id: string; name: string; session: string; cwd?: string; worktree?: string; agent?: string; item?: string; autoExit?: false; at: string; finished?: true; asked?: string }
/** What a park or an unpark did, as `/boss park all` hears it from each main: the children parked (or whose resume was asked), those skipped, those that failed, each by name. */
export interface ParkReport { op: "park" | "unpark"; count: number; names: string[]; skipped: string[]; failed: string[] }
type Op = ParkReport["op"];
interface Session { getSessionFile(): string | undefined; getSessionId(): string; getBranch(): readonly unknown[] }
export interface ParkDeps { controls?(session: Session): boolean; children?(session: Session): HostChild[]; cancel?(id: string, session: Session): Promise<CancelResult>; worktree?(cwd: string): Promise<string | undefined>; now?(): number; tell?(text: string, level?: "info" | "warning" | "error"): void }

/** The top of the git checkout `cwd` is in, or none (no git, no checkout, or no answer in time). */
const gitTop = (cwd: string) => new Promise<string | undefined>((done) => execFileExe("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", deadline: GIT_MS, windowsHide: true }, (error, out) => done(error ? undefined : out.trim() || undefined)));
/** The folder a session file's header names (its first line), or none. */
function headerCwd(file: string): string | undefined {
	try {
		const fd = openSync(file, "r"), buf = Buffer.alloc(16_384);
		try {
			const head = JSON.parse(buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8").split("\n")[0]!) as { type?: string; cwd?: unknown };
			return head.type === "session" && typeof head.cwd === "string" && head.cwd ? head.cwd : undefined;
		} finally { closeSync(fd); }
	} catch { return undefined; }
}
const list = (names: string[]) => names.slice(0, MAX_LIST).join(", ") + (names.length > MAX_LIST ? ` and ${names.length - MAX_LIST} more` : "");
const plural = (n: number) => `${n} subagent${n === 1 ? "" : "s"}`;

/** The words of a report, for the main's own pane and for `/boss park` typed there. */
export function parkText(r: ParkReport): string {
	const head = r.op === "park"
		? (r.count ? `Parked ${plural(r.count)} of this main: ${list(r.names)}. Their worktrees, checkouts and commits stay; /boss unpark resumes them. A subagent launched while the park ran is not parked.` : r.skipped.length || r.failed.length ? "Nothing was parked." : "No subagent of this main runs: nothing to park.")
		: (r.count ? `Asked this main to resume ${plural(r.count)}: ${list(r.names)}. Each leaves the park record as its resume starts.` : r.skipped.length || r.failed.length ? "Nothing was resumed." : "Nothing is parked in this main.");
	return [head, r.skipped.length ? `Skipped: ${list(r.skipped)}.` : "", r.failed.length ? `${r.op === "park" ? "Not parked" : "Kept parked"}: ${list(r.failed)}.` : ""].filter(Boolean).join(" ");
}

/** The message that asks the main's model to resume the parked children, one `subagent_resume` call each. */
export function unparkPrompt(entries: Parked[]): string {
	const call = (e: Parked) => JSON.stringify({ sessionPath: e.session, name: e.name, message: UNPARK_MESSAGE, ...(e.item ? { item: e.item } : {}), ...(e.autoExit === false ? { autoExit: false } : {}) });
	return [`Straw Boss: the boss unparked ${plural(entries.length)} of yours (/boss unpark). They were parked to relieve the machine's load; none of them failed. Resume each one now with the subagent_resume tool, one call per run with exactly these arguments, and do nothing else for them: each reports to you as a normal subagent_result.`, ...entries.map((e) => `- ${call(e)}`)].join("\n");
}

export function createParking(pi: ExtensionAPI, deps: ParkDeps = {}) {
	const children: NonNullable<ParkDeps["children"]> = deps.children ?? hostChildren, cancel: NonNullable<ParkDeps["cancel"]> = deps.cancel ?? hostCancel;
	const worktree = deps.worktree ?? gitTop, now = deps.now ?? Date.now, tell = deps.tell ?? (() => {});
	let sm: Session | undefined, queue: Promise<unknown> = Promise.resolve(), generation = 0, pending = 0;
	const fileOf = (session = sm) => ((f) => (f ? join(artifacts(f), RECORD) : undefined))(session?.getSessionFile());
	const read = (session = sm): Parked[] => {
		const f = fileOf(session);
		try { return f ? ((JSON.parse(readFileSync(f, "utf8")) as { parked?: Parked[] }).parked ?? []).filter((e) => typeof e?.session === "string" && typeof e.name === "string") : []; } catch { return []; }
	};
	const write = (entries: Parked[], session = sm) => {
		const f = fileOf(session);
		if (!f) return;
		if (!entries.length) return void rmSync(f, { force: true });
		mkdirSync(join(f, ".."), { recursive: true });
		writeFileSync(`${f}.tmp`, JSON.stringify({ v: 1, parked: entries }, null, 2), { mode: 0o600 });
		renameSync(`${f}.tmp`, f);
	};
	/** The todo a run is bound to (pi-todo-ledger's `metadata.herdr`): its uid, else `<session8>#<id>`. */
	const itemOf = (id: string, session: Session) => ((t) => (t ? (t.uid ?? `${session.getSessionId().slice(0, 8)}#${t.id}`) : undefined))(todosOfBranch(session.getBranch())?.find((x) => x.runs?.includes(id) || x.agent === id));
	// Capture the load before queueing. The host's global cancel may belong to a successor by the time git answers.
	const refused = (op: Op): ParkReport => ({ op, count: 0, names: [], skipped: [], failed: ["this session no longer controls the subagent host"] });
	const one = (op: Op, source: Session | undefined, fn: (session: Session, controls: () => boolean) => Promise<ParkReport>) => {
		const load = generation, id = source?.getSessionId(), file = source?.getSessionFile();
		const controls = () => !!source && !!sm && generation === load && sm.getSessionId() === id && sm.getSessionFile() === file &&
			source.getSessionId() === id && source.getSessionFile() === file && (deps.controls?.(source) ?? true);
		if (!controls()) return Promise.resolve(refused(op));
		pending++;
		const next = queue.then(() => source && controls() ? fn(source, controls) : refused(op)).finally(() => { pending--; });
		queue = next.catch(() => {});
		return next;
	};

	const park = (source = sm): Promise<ParkReport> => one("park", source, async (session, controls) => {
		const report: ParkReport = { op: "park", count: 0, names: [], skipped: [], failed: [] };
		const kids = children(session);
		if (!kids.length) return report;
		if (!fileOf(session)) return { ...report, failed: ["this session has no session file to keep the park record in"] };
		const at = new Date(now()).toISOString();
		const made = await Promise.all(kids.map(async (k): Promise<Parked> => {
			const item = itemOf(k.id, session), cwd = headerCwd(k.sessionFile), tree = k.worktree ?? (cwd ? await worktree(cwd) : undefined);
			return { id: k.id, name: k.name, session: k.sessionFile, ...(cwd ? { cwd } : {}), ...(tree ? { worktree: tree } : {}), ...(k.agent ? { agent: k.agent } : {}), ...(item ? { item } : {}), ...(k.interactive ? { autoExit: false as const } : {}), at };
		}));
		if (!controls()) return refused("park");
		const sessions = new Set(made.map((e) => e.session));
		write([...read(session).filter((e) => !sessions.has(e.session)), ...made], session); // the record first: a park cut off after this still knows what to resume
		markParked(made.map((e) => e.id));
		const results = await Promise.all(made.map(async (e) => {
			try {
				if (!controls()) throw new Error("session lost control before cancellation");
				return { e, r: await cancel(e.id, session) };
			} catch (error) {
				const r: CancelResult = { details: { error: error instanceof Error ? error.message : String(error) } };
				return { e, r };
			}
		}));
		if (!controls()) return refused("park");
		const finished = new Set<string>(), dropped = new Set<string>(), mine = (x: Parked, ids: Set<string>) => ids.has(x.id) && sessions.has(x.session);
		for (const { e, r } of results) {
			const status = r.details?.status;
			if (status === "confirmed" || status === "requested") (report.count++, report.names.push(e.name));
			else if (status === "already-terminal") (unmarkParked(e.id), report.skipped.push(`${e.name} (it had already finished)`), finished.add(e.id));
			else if (status === "unconfirmed") report.failed.push(`${e.name} (its exit is not confirmed yet: ${r.details?.error ?? "no reason"}; it stays in the record and settles as parked by itself)`);
			else (unmarkParked(e.id), report.failed.push(`${e.name} (${r.details?.error ?? "the cancel did not answer"})`), dropped.add(e.id));
		}
		// Read again: a resume may have taken an entry out meanwhile (the tool_result below); only this park's own changes are applied.
		write(read(session).filter((x) => !mine(x, dropped)).map((x) => (mine(x, finished) ? { ...x, finished: true as const } : x)), session);
		return report;
	});

	const unpark = (source = sm): Promise<ParkReport> => one("unpark", source, async (session, controls) => {
		const report: ParkReport = { op: "unpark", count: 0, names: [], skipped: [], failed: [] };
		const entries = read(session), live = new Set(children(session).map((k) => k.sessionFile)), asked: Parked[] = [], at = new Date(now()).toISOString();
		const kept = entries.flatMap((e): Parked[] => {
			if (e.finished) return (report.skipped.push(`${e.name} (it had already finished)`), []);
			if (live.has(e.session)) return (report.skipped.push(`${e.name} (it runs again)`), []);
			if (!existsSync(e.session)) return (report.failed.push(`${e.name} (its session file ${e.session} is gone)`), [e]);
			const next = { ...e, asked: at };
			return (asked.push(next), report.count++, report.names.push(e.name), [next]);
		});
		if (!controls()) return refused("unpark");
		write(kept, session);
		if (asked.length) steerKept(pi, { customType: UNPARK_TYPE, content: unparkPrompt(asked), display: true, details: { sessions: asked.map((e) => e.session) } }, { triggerTurn: true, deliverAs: "steer" });
		return report;
	});

	pi.on("session_start", (_event, ctx) => { generation++; sm = ctx.sessionManager; });
	pi.on("session_shutdown", () => { generation++; sm = undefined; });
	// A parked run that ended by itself (its cancel was unconfirmed): it finished, so an unpark skips it (host/park.ts).
	onParkedEnd((id) => ((entries) => entries.some((e) => e.id === id && !e.finished) && write(entries.map((e) => (e.id === id ? { ...e, finished: true as const } : e))))(read()));
	// A resume of a parked session: started, it leaves the record; refused or failed, it stays, and the boss hears why.
	pi.on("tool_result", (event) => {
		const path = (event.input as { sessionPath?: unknown }).sessionPath, d = event.details as { id?: unknown; error?: unknown } | undefined;
		if (event.toolName !== "subagent_resume" || typeof path !== "string") return;
		const entries = read(), hit = entries.find((e) => e.session === path);
		if (!hit) return;
		if (!event.isError && typeof d?.id === "string" && d.error === undefined) return void write(entries.filter((e) => e !== hit));
		tell(`Straw Boss: the parked subagent ${hit.name} was not resumed${typeof d?.error === "string" ? ` (${d.error})` : ""}; it stays parked, and /boss unpark asks again.`, "warning");
	});
	return {
		park, unpark, parked: () => read(), busy: () => pending > 0 || read().some((e) => !e.finished),
		/** A park or an unpark asked of this main (the bridge's `park`, for `/boss park all`): done here, and said in this main's own pane too. */
		run: async (op: Op): Promise<ParkReport> => ((r) => (tell(parkText(r), r.failed.length ? "warning" : "info"), r))(await (op === "park" ? park() : unpark())),
	};
}
export type Parking = ReturnType<typeof createParking>;
