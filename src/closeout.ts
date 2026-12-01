import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CloseoutMain, type CloseoutRecord, type CloseoutRun, closedForGood, OPEN, outcomeText, type Stop, stopFor } from "./closeoutrule.ts";
import { execFileExe } from "./exe.mjs";
import { type HerdrRun, panes, type Session, type Sleep, waitFor } from "./herdr.ts";
import { type CancelResult, type HostChild, hostCancel, hostChildren, markClosedOut } from "./host/park.ts";
import { hostOwnsRuns } from "./host/state.ts";
import type { Todo } from "./items.ts";
import { itemOf, stragglers, type Surveyed } from "./stragglers.ts";
import { updateRecord } from "./stragglerrecord.ts";
import { idOfFile, sessionFacts } from "./stragglerscan.ts";
import { loadRecord, recordPath } from "./roles.ts";
import type { Kit } from "./state.ts";
import { todosOfBranch } from "./todo.ts";
import { withTopicLock } from "./topic.ts";

// The close-out of a main closed for good (docs/specs/2026-12-01-straggler-rescue.md §5, S11): in its own process, in its closing path, before pi quits. The record first
// (`<stateDir>/closeouts/<key>.json`, with the role record as it was, so a reopen can restore it); then each open run of the lineage is stopped (a tracked run by the host's own cancel, a pane proven
// to be the run's own by `herdr pane close`, a foreign pane never); then each run's straggler record says `closed-out`, and the close-out record `closed`. Nothing is sent from here: the sb server's
// sweep tells the tower (server/deadwatch.ts). The rules are closeoutrule.ts's.

const GIT_MS = 3000, PANE_MS = 5000;
export const closeoutsDir = (stateDir: string) => join(stateDir, "closeouts");
export const closeoutKey = (file: string) => createHash("sha256").update(file).digest("hex").slice(0, 32);
export const closeoutPath = (stateDir: string, file: string) => join(closeoutsDir(stateDir), `${closeoutKey(file)}.json`);

/** One close-out record, or undefined when it is missing or unreadable. */
export function readCloseout(path: string): CloseoutRecord | undefined {
	try {
		const r = JSON.parse(readFileSync(path, "utf8")) as CloseoutRecord;
		return r?.v === 1 && typeof r.at === "number" && typeof r.main?.session === "string" && typeof r.main.file === "string" && Array.isArray(r.runs) ? r : undefined;
	} catch {
		return undefined;
	}
}
/** Writes a record whole (a temporary file renamed over it, mode 0600). */
export function writeCloseout(path: string, r: CloseoutRecord): void {
	mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(r, null, 2), { mode: 0o600 });
	renameSync(temp, path);
}
/** Every close-out record of the state folder, with its path. */
export function listCloseouts(stateDir: string): { path: string; record: CloseoutRecord }[] {
	let names: string[] = [];
	try { names = readdirSync(closeoutsDir(stateDir)).filter((n) => /^[0-9a-f]{32}\.json$/.test(n)); } catch { /* none */ }
	return names.flatMap((n) => ((path, record) => (record && path === closeoutPath(stateDir, record.main.file) ? [{ path, record }] : []))(join(closeoutsDir(stateDir), n), readCloseout(join(closeoutsDir(stateDir), n))));
}
/** The close-out record of the session whose id is `session`, if any. */
export const closeoutOf = (stateDir: string, session: string) => listCloseouts(stateDir).find((c) => c.record.main.session === session);
/** Changes a record under its lock (topic.ts's pattern), read afresh inside it; `change` returns false to write nothing. */
export function changeCloseout<T>(path: string, change: (r: CloseoutRecord | undefined) => T): T {
	return withTopicLock(path, () => change(readCloseout(path)));
}

export interface CloseoutDeps {
	run: HerdrRun;
	sleep: Sleep;
	now(): number;
	stateDir: string;
	/** The closing main as its record names it, or undefined when this session is no main. */
	main(): CloseoutMain | undefined;
	role(): "main" | "member" | "train" | "tower" | undefined;
	/** The role record as it is now (roles.ts), and whether the session handed over (`successor`). */
	roleRecord(): { handedOver?: unknown } | undefined;
	successor(): boolean;
	survey(): Promise<Surveyed[]>;
	children(): HostChild[];
	todos(): Todo[] | undefined;
	itemOf(todos: Todo[] | undefined, id: string): string | undefined;
	/** Marks runs closed out in the host's slot (host/park.ts), and cancels one through the host. */
	mark(ids: string[]): void;
	cancel(id: string): Promise<CancelResult>;
	git?(cwd: string, args: string[]): Promise<string | undefined>;
}

const gitRun = (cwd: string, args: string[]) => new Promise<string | undefined>((done) => execFileExe("git", ["-C", cwd, ...args], { encoding: "utf8", deadline: GIT_MS, windowsHide: true }, (error, out) => done(error ? undefined : out.trim() || undefined)));

/** The close-out; `run` resolves once the record says `closed`, or with what it reached when the caller stops waiting (closing.ts waits 20 s at most). */
export function createCloseout(d: CloseoutDeps) {
	const git = d.git ?? gitRun;
	async function run(): Promise<"none" | "closed"> {
		const main = d.main();
		if (!main || d.role() !== "main" || d.roleRecord()?.handedOver || d.successor()) return "none";
		const surveyed = await d.survey(), kids = d.children();
		for (const k of kids) if (!surveyed.some((x) => x.run.id === k.id)) surveyed.push({ run: { id: k.id, launcher: main.file, session: k.sessionFile, name: k.name, ...(k.agent ? { agent: k.agent } : {}), autoExit: !k.interactive, persistent: false, activityMs: d.now(), resume: false, script: "" }, verdict: { state: "tracked", reason: "Maestro tracks it" }, panes: [] });
		const open = surveyed.filter((x) => OPEN.includes(x.verdict.state));
		if (!closedForGood({ role: "main", handedOver: false, successor: false, openRuns: open.length })) return "none";
		const todos = d.todos(), path = closeoutPath(d.stateDir, main.file), key = closeoutKey(main.file), at = d.now();
		const runs: (CloseoutRun & { stop: Stop; launcher: string })[] = await Promise.all(open.map(async (x) => {
			const r = x.run, own = x.panes.find((p) => p.shape === "script"), item = d.itemOf(todos, r.id), subject = todos?.find((t) => t.uid === item || t.runs?.includes(r.id))?.subject, cwd = sessionFacts(r.session).cwd;
			const worktree = cwd ? await git(cwd, ["rev-parse", "--show-toplevel"]) : undefined, branch = worktree ? await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]) : undefined;
			const stop = stopFor(x.verdict.state, Boolean(own)), pane = stop === "close-pane" ? (own?.pane ?? x.verdict.adopt) : x.panes[0]?.pane;
			return { id: r.id, name: r.name, ...(r.agent ? { agent: r.agent } : {}), ...(item ? { item } : {}), ...(subject ? { subject } : {}), session: r.session, ...(cwd ? { cwd } : {}), ...(worktree ? { worktree } : {}), ...(branch ? { branch } : {}), ...(r.autoExit ? {} : { autoExit: false as const }), state: x.verdict.state, ...(pane ? { pane } : {}), stop, launcher: r.launcher };
		}));
		const plainRuns = () => runs.map(({ stop: _s, launcher: _l, ...x }) => x);
		const record: CloseoutRecord = { v: 1, at, step: "closing", main, role: d.roleRecord() ?? null, lineage: [...new Set(open.map((x) => x.run.launcher))], runs: plainRuns() };
		writeCloseout(path, record); // the record first: a close-out cut off after this is still told
		d.mark(runs.filter((r) => r.stop === "cancel").map((r) => r.id));
		await Promise.all(runs.map(async (r) => {
			try {
				if (r.stop === "cancel") {
					const res = await d.cancel(r.id), status = res.details?.status;
					r.outcome = status === "confirmed" || status === "requested" || status === "already-terminal" ? outcomeText("cancel", true) : outcomeText("cancel", res.details?.error ?? `the cancel answered ${status ?? "nothing"}`);
				} else if (r.stop === "close-pane" && r.pane) {
					await d.run(["pane", "close", r.pane]);
					const gone = await waitFor(d.sleep, async () => !(await panes(d.run).catch(() => [])).some((p) => p.pane_id === r.pane), PANE_MS, 250);
					r.outcome = gone ? outcomeText("close-pane", true) : outcomeText("close-pane", `pane ${r.pane} was still open after 5 s`);
				} else r.outcome = outcomeText("none", true, r.state === "foreign" ? r.pane : undefined);
			} catch (error) {
				r.outcome = outcomeText(r.stop, (error as Error).message);
			}
		}));
		const when = new Date(d.now()).toISOString();
		for (const r of runs) updateRecord(r.launcher, (rec) => void (rec.runs[r.id] = { file: r.session, name: r.name, state: "closed-out", at: when, closeout: key, ...(r.pane ? { pane: r.pane } : {}) }));
		writeCloseout(path, { ...record, step: "closed", runs: plainRuns() });
		return "closed";
	}
	return { run };
}

/** The close-out of this session as index.ts wires it into its close (closing.ts): only a main under sb's own host has one. */
export function mainCloseout(kit: Kit, sessions: () => Promise<Session[]>): () => Promise<unknown> {
	const { pi, cfg, s, guiDir } = kit;
	const branch = () => s.branch?.() ?? [];
	const survey = () => stragglers({ run: cfg.run, now: cfg.now, stateDir: guiDir, file: () => s.file, entries: branch, sessions, children: hostChildren, todos: () => todosOfBranch(branch()), deliver: () => {}, tell: () => {}, note: () => {}, emit: () => {} }).survey();
	const main = (): CloseoutMain | undefined => (s.file && s.at?.workspaceId ? { session: idOfFile(s.file), file: s.file, name: pi.getSessionName() || s.ownName || idOfFile(s.file).slice(0, 8), ...(s.duty ? { kind: s.duty } : {}), workspace: s.at.workspaceId, ...(s.at.tabId ? { tab: s.at.tabId } : {}), cwd: cfg.cwd(), ...(s.openedBy ? { openedBy: s.openedBy } : {}) } : undefined);
	const close = createCloseout({
		run: cfg.run, sleep: cfg.sleep, now: cfg.now, stateDir: guiDir, main, role: kit.role, roleRecord: () => (s.file ? loadRecord(recordPath(guiDir, s.file)) : undefined), successor: () => Boolean(s.saved.successor),
		survey, children: hostChildren, todos: () => todosOfBranch(branch()), itemOf: (todos, id) => itemOf(todos, id, s.file ? idOfFile(s.file) : ""), mark: markClosedOut, cancel: hostCancel,
	});
	return () => (hostOwnsRuns() ? close.run() : Promise.resolve("none"));
}
