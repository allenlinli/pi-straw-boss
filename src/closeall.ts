import type { Reply } from "./control.ts";
import { type HerdrRun, isHead, isStandin, isSub, type Pane, panes, parentOf, result, type Session, type Sleep, tabs, workspaces } from "./herdr.ts";
import { isSessionRole } from "./trainrole.ts";
const ROLES = new Set<string>(["tower", "main", "member"]), SETTLED = new Set(["idle", "done"]);
const SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh", "tcsh", "csh", "nu", "login"]);
const CHECK_ROUNDS = 3, CHECK_GAP_MS = 2000;
const no = (status: number, error: string, reason: string): Reply => ({ status, body: { error, reason } });
/** What runs in a shell pane's foreground besides the shell; undefined when Herdr cannot say. */
async function foreground(run: HerdrRun, paneId: string): Promise<string[] | undefined> {
	try {
		const procs = (await result(run, ["pane", "process-info", "--pane", paneId])).process_info?.foreground_processes as { name?: string; argv0?: string }[] | undefined;
		if (!Array.isArray(procs)) return undefined;
		return procs.map((p) => String(p.argv0 ?? p.name ?? "").replace(/^-/, "").split("/").pop()!).filter((n) => !SHELLS.has(n));
	} catch {
		return undefined;
	}
}

export async function survey(run: HerdrRun, workspaceId: string, live: Session[], serviced = false) {
	const all = await workspaces(run), ws = all.find((w) => w.workspace_id === workspaceId);
	if (!ws) return undefined;
	const reasons: string[] = [], agents: Session[] = [];
	if (isSub(ws)) reasons.push(`${ws.label} is a sub workspace; close the base it belongs to`);
	if (isHead(ws)) reasons.push("the head tower's workspace is not closed this way; close the head tower instead");
	// A sub workspace is not closed: anything running in it would lose the base it reports to.
	for (const sub of all.filter((w) => isSub(w) && parentOf(all, w)?.workspace_id === workspaceId)) {
		const ps = await panes(run, sub.workspace_id), busy = ps.filter((p) => p.agent && !isStandin(p)).length;
		if (busy) reasons.push(`its sub workspace ${sub.label} runs ${busy} agent${busy > 1 ? "s" : ""}`);
		for (const p of ps.filter((x) => !x.agent || isStandin(x))) if (!isStandin(p) && (await foreground(run, p.pane_id))?.length !== 0) reasons.push(`pane ${p.pane_id} in its sub workspace ${sub.label} runs something`);
	}
	const here = await panes(run, workspaceId), sessionAt = (p: Pane) => live.find((s) => s.herdrLocation?.paneId === p.pane_id);
	for (const t of await tabs(run, workspaceId)) {
		for (const p of here.filter((x) => x.tab_id === t.tab_id)) {
			const session = sessionAt(p), who = session?.name ?? `pane ${p.pane_id}`;
			if (serviced && p.tokens?.sb_role === "tower") {
				if (p.agent === "pi" && !SETTLED.has(p.agent_status ?? "")) reasons.push(`${who} is ${p.agent_status ?? "in an unknown state"}`);
				continue;
			}
			if (!p.agent || isStandin(p)) {
				const fg = isStandin(p) ? [] : await foreground(run, p.pane_id);
				if (!fg) reasons.push(`Herdr cannot say what runs in pane ${p.pane_id}`);
				else if (fg.length) reasons.push(`pane ${p.pane_id} runs ${fg.join(", ")}`);
				continue;
			}
			const role = p.tokens?.sb_role ?? "";
			if (role === "train") {
				reasons.push(`a train runs in this tab (${who}); only the tower closes it, with boss_close_main`);
				continue;
			}
			if (p.agent !== "pi") reasons.push(`pane ${p.pane_id} runs ${p.agent}, which Straw Boss cannot ask to quit`);
			else if (!ROLES.has(role)) reasons.push(`${who} is a subagent or outside the net`);
			if (p.agent !== "pi" || !ROLES.has(role)) continue;
			if (!SETTLED.has(p.agent_status ?? "")) reasons.push(`${who} is ${p.agent_status ?? "in an unknown state"}`);
			if (session) agents.push(session);
			else reasons.push(`${who} is not on the intercom net`);
		}
	}
	return { agents, reasons };
}

/** Each session's own side, through its bridge. A bridge that has not told this server about itself yet (one just started) gets another round after the net is read again. */
async function askSessions(d: Pick<CloseDeps, "sleep" | "check">, agents: Session[], refresh?: () => Promise<unknown>) {
	const reasons: string[] = [], named = (s: Session) => s.name ?? s.id.slice(0, 8);
	let pending = agents;
	for (let round = 0; pending.length && round < CHECK_ROUNDS; round++) {
		if (round) (await d.sleep(CHECK_GAP_MS), await refresh?.());
		const got = await Promise.all(pending.map(async (s) => ({ s, r: await d.check(s.id) })));
		for (const { s, r } of got) if (r?.reason) reasons.push(`${named(s)}: ${r.reason}`);
		pending = got.filter(({ r }) => !r).map(({ s }) => s);
	}
	for (const s of pending) reasons.push(`${named(s)} did not answer the check (an older pi-straw-boss, or a stuck session)`);
	return reasons;
}

interface CloseDeps { run: HerdrRun; sleep: Sleep; sessions(): Promise<Session[]>; check(key: string): Promise<{ reason?: string } | undefined>; service?(workspace: string): boolean }

/** Check the named base and every member before closing. Recheck Herdr and the server's own session just before the batch. */
export async function closeAll(d: CloseDeps, me: string, closeBase: (workspace: string) => Promise<Reply>, refresh?: () => Promise<unknown>, by?: string, workspace?: string): Promise<Reply> {
	const live = await d.sessions(), alive = new Set(live.map((s) => s.id)), ps = await panes(d.run), lives = (p: Pane) => live.some((s) => s.herdrLocation?.paneId === p.pane_id);
	// Only the invoker's own base: the other bases of the net are not its to close.
	const baseOf = (id?: string) => (id ? live.find((s) => s.id === id)?.herdrLocation?.workspace?.id : undefined), mine = baseOf(me), theirs = workspace ?? baseOf(by);
	if (!theirs) return no(400, "bad_request", "Close all needs a base: name its workspace, or ask from a session of the net.");
	// A role token outlives its pi up to its TTL: only a live tower, main, or member puts a workspace on the net.
	const bases = (await workspaces(d.run)).filter((w) => w.workspace_id === theirs && !isSub(w) && ((w.tokens?.tower && alive.has(w.tokens.tower)) || ps.some((p) => p.workspace_id === w.workspace_id && isSessionRole(p.tokens?.sb_role) && lives(p))));
	if (!bases.length) return no(404, "not_found", "That workspace is not a base on the net.");
	const surveyAll = async (sessions: Session[]) => Promise.all(bases.map(async (w) => ({ w, sv: await survey(d.run, w.workspace_id, sessions, d.service?.(w.workspace_id)) })));
	const first = await surveyAll(live), reasons = first.flatMap(({ w, sv }) => (sv ? sv.reasons.map((r) => `${w.label}: ${r}`) : []));
	reasons.push(...(await askSessions(d, first.flatMap(({ sv }) => sv?.agents ?? []), refresh)));
	if (!reasons.length) reasons.push(...(await surveyAll(await d.sessions())).flatMap(({ w, sv }) => (sv?.reasons ?? []).map((r) => `${w.label}: ${r}`)));
	if (reasons.length) return no(409, "refused", `Nothing was closed: ${reasons.join("; ")}.`);
	const order = bases, done: string[] = [];
	const stop = (why: string) => no(409, "close_failed", `${why} Closed before it: ${done.join(", ") || "none"}; the rest stay open.`);
	for (const w of order) {
		// The run takes minutes: each base is looked at again just before it closes (a shell job, a subagent left running), and the server's own
		// session, which its batch does not ask, is checked again before its base closes with it.
		const sv = await survey(d.run, w.workspace_id, await d.sessions(), d.service?.(w.workspace_id));
		if (!sv) continue; // closed by someone else meanwhile
		const late = [...sv.reasons, ...(w.workspace_id === mine ? ((r) => (r?.reason ? [r.reason] : r ? [] : ["this server's session did not answer"]))(await d.check(me)) : [])];
		if (late.length) return stop(`${w.label} cannot close now: ${late.join("; ")}.`);
		const r = await closeBase(w.workspace_id);
		if (r.status === 404) continue;
		if (r.status !== 200) return stop((r.body as { reason?: string }).reason ?? `${w.label} did not close.`);
		done.push(w.label);
	}
	return { status: 200, body: { closed: done } };
}
