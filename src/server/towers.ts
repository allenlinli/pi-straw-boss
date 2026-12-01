import type { Live, Towers, TowerRow, TowersOptions } from "./towertypes.ts";
import { phrase } from "./phrase.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { type Control } from "../closemain.ts";
import { headModel, isHead, isSub, panes, towerModel, workspaces } from "../herdr.ts";
import { fieldsOf } from "../header.ts";
import { nameOf } from "../reach.ts";
import { isSessionRole } from "../trainrole.ts";
import { trustDir } from "../trust/files.ts";
import { towerId } from "./record.ts";
import { createHead } from "./head.ts";
import { asked, checkSupersedes, endTry, isAct, noteToolCall, openAsk, parkAsk } from "./headasks.ts";
import { basisOf, parkedRows, parkedText, parkOpen, type Target } from "./autotower.ts";
import { returner } from "./autoreturn.ts";
import { UNATTENDED } from "./autoops.ts";
import { autoAnswer, headHost, headTool, type HeadPort } from "./headtools.ts";
import { runApprover } from "./runapprove.ts";
import { createStanding } from "./standing.ts";
import { createKids } from "./runkids.ts";
import { resolvePi } from "./runchild.ts";
import { digestOf, headLabel, openCards, waitList, waitRows } from "./waitlist.ts";
import { workerDoor, workerEndsOf } from "./workerwire.ts";
import { addRoute, answeredAsks, dropAsk, dropOpened, type Peer, readRoutes, openedFor, routedAsk, setStop } from "./allyroute.ts";
import { createRevoker, type OpenedMain } from "./revoke.ts";
import { gatherDead, noteMissed, sessionsDir } from "../revive.ts";
import { type LinkWaits } from "./linkwaits.ts";
import { createUnitStop, kindOfPane, type MainFact } from "./unitstop.ts";
import { createRuns, type Runs } from "./runs.ts";
import { sessionsRoot } from "./bossconv.ts";
import { addExpect } from "./towerrunstore.ts";
import { runTool } from "./runtools.ts";
import { LEDGER_KEY } from "./ledgersweep.ts";
import { namedOnly, runEvents, unforwardedSlip, unforwardedWait } from "./runevents.ts";
import { allyReceipts } from "./linkreceipts.ts";
import { localeOf } from "../locale.ts";
import { lateNotice, pressRequest } from "./waitpress.ts";
import { type Entry, memoryRequest, memoryTool, readMemory } from "./towermemory.ts";
import { readTowerRuns } from "./towerruns.ts";
import { createGate } from "./towergate.ts";
import { rotatedTo } from "../rotationmarks.ts";
import { appendQuiet, HEAD_KEY, queueLength, readQueue, towerDir, unbindDir } from "./towerstore.ts";
import { createTowersCore, RECOVER_MS, REGISTER_WAIT_MS } from "./towercore.ts";
import { createTowerRef } from "./towerref.ts";
import { createTowerIdentity } from "./toweridentity.ts";
import { createTowerSeat } from "./towerseat.ts";
import { createTowerStart } from "./towerstart.ts";
export type { Towers, TowerRow, Ensured, TowersOptions } from "./towertypes.ts";

// The tower service without runs (docs/specs/2026-10-26-sb-backend.md, The tower service; build step B4), behind `towerRuns.enabled`. The server stands in for a workspace's tower:
// it makes the tower tab with a standing pane that sits at its shell prompt, registers the tower identity (`sb-tower-<workspace>`, with a cwd of its own) with pi-intercom, writes
// the tokens the guard, `tower_list`, the dashboard, and the sidebar find the tower by, finds the tab again after a Herdr restart, watches the head workspace for the digest, and
// keeps the opener's ledger and the `close-main` channel. It starts no pi: what reaches the identity is queued, and nothing wakes (runs come with B5).
//
// One identity is one pi-intercom connection and one headless kit (the modules of a pi session get the channel and the outbox from it), so the opener, the `close-main` ask, and
// the sender are the ones a tower session used, with the identity as their `me()`.

export { RUN_SEND_CAP_MS } from "./towercore.ts";

export function createTowers(o: TowersOptions): Towers {
	const core = createTowersCore(o, {
		get runs() { return runs; },
		get proven() { return proven; },
		get standing() { return standing; },
		get renew() { return renew; },
		get stow() { return stow; },
		get unstow() { return unstow; },
		get workerEnds() { return workerEnds; },
		get gate() { return gate; },
		get residentOf() { return residentOf; },
		get adopt() { return adopt; },
		get release() { return release; },
		get publish() { return publish; },
		get cardsFor() { return cardsFor; },
		get refOf() { return refOf; },
		get holds() { return holds; },
		get cardsElsewhere() { return cardsElsewhere; },
		get locate() { return locate; },
		get lose() { return lose; },
		get register() { return register; },
		get prove() { return prove; },
		get herdrChanged() { return herdrChanged; },
		get look() { return look; },
		get revoker() { return revoker; },
		get reseat() { return reseat; },
	});
	const { slot, run, sleep, now, log, services, headLive, cfg, headless, noteHead, isHeadL, error, tabless, opening, timers } = core;
	const { allyPort, refOf } = createTowerRef(core);
	const runs: Runs = createRuns({ slot, run, sleep, now, log, sessions: sessionsRoot(core.o.env), enabled: core.o.enabled, max: () => readTowerRuns(slot.stateDir).max, retryLoadLimit: () => readTowerRuns(slot.stateDir).retryLoadPerCore, trustDir: trustDir(slot.stateDir), model: () => towerModel(slot.stateDir), headModel: () => headModel(slot.stateDir), ...(allyPort ? { ally: allyPort } : {}), unforwarded: async (run, ws) => unforwardedWait(slot, ws, run, await core.o.sessions().then((x) => new Set(x.map((s) => s.id)), () => undefined), (event, facts) => log.line(event, facts)), unforwardedSlip: async (run, ws) => unforwardedSlip(slot, ws, run, { live: await core.o.sessions().then((x) => new Set(x.map((s) => s.id)), () => undefined), startedAt: core.o.startedAt, log: (event, facts) => log.line(event, facts) }), namedOnly,
		kids: createKids({ port: { on: () => readTowerRuns(slot.stateDir).headless, pi: () => resolvePi(core.o.env, readTowerRuns(slot.stateDir).pi), env: core.o.env, herdr: slot.herdr, dir: (ws) => towerDir(slot, ws), ...core.o.kidsPort }, log, now }),
		towerHealth: async (ws, runId, state) => {
			const l = services.get(ws), h = headLive(), key = `tower-health:${runId}:${state}`;
			const text = `Tower ${l?.record.label ?? ws} (${ws}) ${state === "held" ? "is held after repeated run failures. Its queue is kept." : "has recovered: a run finished successfully."}`;
			if (!h || !runs.notice(h.record.workspace, text, key)) appendQuiet(slot, HEAD_KEY, { kind: "notice", text, at: new Date(now()).toISOString(), messageId: key });
			if (!l?.control || !l.reach || l.stopped) return;
			const net = await l.reach.read();
			const mainPanes = new Set(net.ps.filter(p => p.workspace_id === ws && p.tokens?.sb_role === "main").map(p => p.pane_id));
			await Promise.all(net.sessions.filter(s => s.herdrLocation?.workspace?.id === ws && mainPanes.has(s.herdrLocation.paneId ?? "")).map(async s => {
				if (!await l.control!.notify(s.id, { text, key, state })) log.line("tower-health-not-taken", { workspace: ws, session: s.id, state });
			}));
		},
		allyEnded: (end) => allyReceipts({ slot, now, unattended: () => core.o.unattended?.() === true, answered: (run, ask) => answered.has(run, ask), label: () => core.o.ally?.selfLabel?.() ?? "the box", log: (event, facts) => log.line(event, facts), send: (ws, device, text, inReplyTo) => core.o.link ? core.o.link({ op: "send", device, text, reply: false, inReplyTo }, services.get(ws)?.record.id ?? "", true) : Promise.reject(new Error("no link holder")) })(end), ...core.o.runs });

	const gate = createGate({ slot, now, sleep, log: (event, facts) => log.line(event, facts), notice: (workspace, text, key) => runs.notice(workspace, text, key) });
	const standing = createStanding({ run, api: cfg.api, world: cfg.world, sleep, now, log, command: core.o.promptCommand ?? (() => undefined), timers: core.o.standing, ...(core.o.standingWait ? { wait: core.o.standingWait } : {}), ...(core.o.runs?.platform ? { platform: core.o.runs.platform } : {}), ...(core.o.runs?.alive ? { alive: core.o.runs.alive } : {}), locale: () => localeOf(core.o.env, slot.stateDir), attended: () => !core.o.unattended?.(), once: () => headless() });
	const { release, publish, register } = createTowerIdentity(core);
	const { proven, renew, stow, unstow, holds, locate, lose, prove, herdrChanged, look, reseat, unseat } = createTowerSeat(core);
	const { residentOf, adopt, activate, answer, ensure, openHeadless } = createTowerStart(core);

	// --- the head tower ------------------------------------------------------------------------------------------------------------------------------------------------------

	const head = createHead<Live>({
		slot, run, api: cfg.api, env: core.o.env, log, sleep, now, registerMs: core.o.registerMs ?? REGISTER_WAIT_MS, enabled: core.o.enabled, stopped: () => core.n.stopped, activate, live: headLive,
		holder: (workspace) => { const l = services.get(workspace); return l && !l.stopped ? l : undefined; }, recovering: () => now() < core.n.recoverUntil,
		locate, prove: (l, pane) => prove(l, pane), lose, adopt: (record) => adopt(record, true, true),
		answer: (l, opened) => ({ ...answer(l, opened), tab: l.record.tab, pane: l.record.pane }),
	});
	const ensureHead = async () => {
		const got = await head.ensure();
		if (got.opened) noteHead("head tower opened");
		return got;
	};
	const row = (l: Live): TowerRow => ({ workspace: l.record.workspace, label: l.record.label, id: l.record.id, state: l.state, queue: queueLength(slot, l.record.workspace), ...(runs.status(l.record.workspace) ? { service: runs.status(l.record.workspace)! } : {}) });

	const need = (workspace: string, forHead = false) => {
		const l = services.get(workspace);
		if (!l || l.stopped) throw new Error(`The sb server stands in for no tower of workspace ${workspace}`);
		// The head opens no tabs (HT-D2) and closes no mains: it forwards to the workspace towers, which do (HH1-F006). Its run's own tools come through here with `forHead`.
		if (isHeadL(l) && !forHead) throw new Error(`${l.record.label} is the head tower's workspace: it opens and closes no mains, a workspace tower does`);
		if (l.state !== "live" || (!forHead && (!l.open || !l.control))) throw new Error(`The tower of workspace ${workspace} is not registered with pi-intercom yet (${l.state})`);
		return l;
	};
	/** A main that accepted the close has no use for its opened route (a main the boss closes is let go when the next one opens, or after a week). A route file that cannot be written does not undo the close. */
	const forgetClosed = <T extends { main?: string }>(ws: string, closed: T): T => { try { if (closed.main) dropOpened(slot, ws, closed.main, now()); } catch (cause) { error("ally-route", (cause as Error).message); } return closed; };
	/** The mains ally runs opened end with their controller's dispatch (revoke.ts): asked to quit as `boss_close_main` asks, the admins told through the same notice channel as a run's end. */
	/** The `opened` rows of every live service: a main an ally run opened for a device, with the stop the box accepted for it, if any. */
	const openedRows = (): OpenedMain[] => (core.o.ally ? [...services.values()].filter((l) => !l.stopped && l.state === "live" && l.control && !isHeadL(l)).flatMap((l) => readRoutes(slot, l.record.workspace, now()).filter((r) => r.kind === "opened").map((r) => ({ workspace: l.record.workspace, label: l.record.label, main: r.to, name: r.name, device: r.device, deviceLabel: r.label, team: r.team, ...(r.level ? { level: r.level } : {}), ...(r.pane ? { pane: r.pane } : {}), ...(r.worker ? { worker: true as const } : {}), ...(r.stop ? { stop: r.stop } : {}) }))) : []);
	const workerEnds = workerEndsOf({ slot, now, log, ...(core.o.link ? { link: core.o.link } : {}), live: () => [...services.values()].filter((l) => !l.stopped && l.state === "live" && l.control && !isHeadL(l)), forget: (ws, main) => void forgetClosed(ws, { main }), notice: (ws, text, key) => void runs.notice(ws, text, key) });
	const revoker = createRevoker({
		opened: openedRows,
		known: (team) => core.o.ally?.known?.(team) ?? true, standing: (device, team) => core.o.ally?.standing(device, team),
		close: async (workspace, main, mode) => void (await need(workspace).control!.closeMain(main, mode === "interrupt" ? { interrupt: true } : undefined)), paneGone: async (workspace, pane) => { if (!pane) return false; try { const net = await need(workspace).reach!.read(); return !net.ps.some((p) => p.pane_id === pane); } catch { return false; } }, // Herdr's listing is the second witness that a main is gone; no pane or a failed read confirms nothing
		forget: (workspace, main) => void forgetClosed(workspace, { main }), signal: (s) => core.o.runs?.signal?.(s), log: ({ event, ...rest }) => log.line(String(event), rest as Record<string, string>),
		label: (team, device) => core.o.ally?.label?.(team, device) ?? device.slice(0, 6), audit: (entry) => core.o.ally?.audit?.(entry),
	});
	/** A remote stop (unitstop.ts): which main and whose is decided from the route table, the roster, and the main's pane token; an accepted stop is written on the route and the revoker sweeps at once. */
	const unitStop = createUnitStop({
		box: () => core.o.ally?.box?.(), opened: openedRows, admin: (team, device) => core.o.ally?.admin?.(team, device) ?? false,
		witness: async (row) => {
			const net = await need(row.workspace).reach!.read(), session = net.sessions.find((x) => x.id === row.main);
			const token = net.ps.find((p) => p.pane_id === (session?.herdrLocation?.paneId ?? row.pane))?.tokens?.sb_opened_by;
			return { ...(typeof token === "string" && token.startsWith("link:") ? { device: token.replace(/^(link:)+/, "") } : {}), ...(session ? { name: nameOf(session) } : {}) };
		},
		record: (row, stop, name) => setStop(slot, row.workspace, row.main, stop, now(), name), sweep: () => void revoker.sweep(true), signal: (s) => core.o.runs?.signal?.(s),
		tell: async (team, device, notice) => { if (!core.o.ally?.tell) throw new Error("This server has no link holder to tell the sender"); await core.o.ally.tell(team, device, notice); },
		label: (team, device) => core.o.ally?.label?.(team, device) ?? device.slice(0, 6), audit: (entry) => core.o.ally?.audit?.(entry), now,
	});
	const mains = async (): Promise<MainFact[]> => {
		const out: MainFact[] = [], rows = openedRows();
		// The read is of the whole computer (the broker's sessions and Herdr's panes), so one serves every row.
		const net = rows[0] ? await need(rows[0].workspace).reach!.read().catch(() => undefined) : undefined;
		for (const row of rows) {
			const session = net?.sessions.find((x) => x.id === row.main);
			const pane = net?.ps.find((p) => p.pane_id === (session?.herdrLocation?.paneId ?? row.pane));
			const kind = kindOfPane(pane?.tokens);
			out.push({ row, name: session ? nameOf(session) : row.name, state: pane?.agent_status ?? "unknown", ...(kind !== undefined ? { kind } : {}) });
		}
		return out;
	};
	const answered = answeredAsks(now); // run id → asks it answered: kept out of a route, as the Mac closes an answered ask
	/** The tools a run calls, done as the workspace's tower identity (runtools.ts). A failure that comes after the run has gone is told to the next run as a notice. */
	const runToolFor = async (request: Record<string, unknown>) => {
		const who = runs.runOf(request.token);
		if (!who) throw new Error("unknown_token");
		const name = typeof request.tool === "string" ? request.tool : "", args = (typeof request.args === "object" && request.args !== null ? request.args : {}) as Record<string, unknown>;
		if (name === "ledger_sweep") {
			const key = who.kind === "head" ? runs.headNotice(request.token, request.turn, LEDGER_KEY) : undefined;
			if (!key || !core.o.server?.ledgerSweep || Object.keys(args).length) throw new Error("ledger_sweep requires the scheduled head notice and takes no arguments");
			const details = await core.o.server.ledgerSweep(key);
			return { text: JSON.stringify(details), details };
		}
		const l = need(who.workspace, who.kind === "head"), ws = who.workspace;
		// What an ally run waits on or opens is its device's: the routes (allyroute.ts) send those sessions' answers to the device's next ally run, never to a local run, and its opened mains have a ledger of their own.
		const peer: Peer | undefined = who.kind === "ally" && who.device && who.team ? { device: who.device, label: who.deviceLabel ?? who.device.slice(0, 6), short: who.deviceShort ?? who.device.slice(0, 6), team: who.team, teamName: who.teamName ?? who.team.slice(0, 6) } : undefined;
		const route = (to: string, name: string, kind: "expect" | "opened", ask?: string, live?: ReadonlySet<string>, panes?: ReadonlySet<string>, pane?: string) => { try { addRoute(slot, ws, { ...peer!, to, name, kind, at: now(), ...(ask ? { ask } : {}), ...(pane ? { pane } : {}), ...(kind === "opened" && who.level ? { level: who.level } : {}) }, now(), live, panes); } catch (cause) { error("ally-route", (cause as Error).message); } };
		const ev = runEvents({ slot, ws, who, label: l.record.label, read: () => l.reach!.read(), ally: () => runs.takenIds(who.id) }), { mainOf } = ev;
		const host = {
			reach: l.reach!, open: peer ? async (request: Parameters<NonNullable<Live["open"]>>[0]) => { if (request.role === "worker") return workerDoor({ slot, ws, who, peer, request, answered, l, o: core.o, now, log, run }); const opened = await l.openAlly!(request); const net = await l.reach!.read().catch(() => undefined), live = net && new Set(net.sessions.map((x) => x.id)), panes = net && new Set(net.ps.map((p) => p.pane_id)); route(opened.main, "opened main", "opened", routedAsk(answered, who.id, who.asks ?? []), live, panes, opened.pane); return opened; } : l.open!, closeMain: (l.control ? async (query: string) => forgetClosed(ws, await l.control!.closeMain(query)) : undefined) as unknown as Control["closeMain"], now, boardDir: join(slot.stateDir, "board"), slotDir: slot.dir, label: l.record.label, ...(l.control && !peer ? { closePane: (pane: string) => l.control!.closePane(pane), deadPanes: () => l.control!.deadPanes() } : {}), stateDir: slot.stateDir, // a local run's dead panes (deadpane.ts); an ally run is refused them (runtools.ts)
			link: async (body: Record<string, unknown>) => ((await core.o.link?.(body, l.record.id, true)) ?? { ok: false, code: "no_holder", error: "The link holder is not running in the sb server" }) as { ok: boolean; error?: string },
			server: core.o.server ?? { status: () => ({}), logs: () => [], restart: () => Promise.reject(new Error("The server cannot restart itself here")) },
			expect: (to: string, name: string, text: string) => { if (peer) return route(to, phrase(name, 40), "expect"); try { addExpect(slot, ws, { to, name, at: now(), first: phrase(text, 80) }, now()); } catch (cause) { error("expects", (cause as Error).message); } },
			who, identity: l.record.id, requests: l.requests, startedAt: core.o.startedAt,
			// A headless run's approvals are the server's own dialogs (`runApprove`), bound to the run and the call; a run in a pane has the hub's, relayed by the bridge on its pane.
			allow: (q: { toolCallId: string; tool: string; args: unknown }) => (!core.o.allows ? Promise.resolve({ ok: false as const, reason: "this server holds no Allows" }) : who.headless ? Promise.resolve(core.o.allows.takeRun({ run: who.id, ...q })) : core.o.allows.take({ pane: who.pane, ...q, sessions: () => l.client!.listSessions() })),
			allowRequest: (q: { toolCallId: string; lines: string[] }) => (!core.o.allows ? Promise.resolve({ ok: false as const, reason: "this server holds no Allows" }) : who.headless ? Promise.resolve(core.o.allows.takeRunRequest({ run: who.id, ...q })) : core.o.allows.takeRequest({ pane: who.pane, ...q, sessions: () => l.client!.listSessions() })),
			asks: core.o.asks ?? { open: () => { throw new Error("this server keeps no asks"); } },
			forwardEvent: ev.forwardEvent, waitEvents: ev.waitEvents, allyMessages: () => runs.allyMessages(request.token), askedIn: (ask: string) => runs.askedIn(request.token, ask), ...(core.o.waits ? { waits: core.o.waits } : {}),
			took: ev.took, copiesOf: ev.copiesOf, headEvents: ev.headEvents, deliveryOf: (ids: readonly string[], send: string) => runs.deliveryOf(who.id, ids, send),
			// A reply that settles a blocked call_tower this run took, while auto mode is on, is listed for the return list with the basis it names (autotower.ts `basisOf`) or `none`.
			decided: (to: string, gist: string, basis: unknown) => {
				if (!core.o.auto?.view().on) return;
				const blocked = readQueue(slot, ws).some((e) => e.taken?.run === who.id && e.kind === "intercom" && e.from?.id === to && ((f) => f?.kind === "call_tower" && f.why === "blocked")(fieldsOf(e.text)));
				if (blocked) core.o.auto.decided({ run: who.id.slice(0, 8), to, gist, basis: basisOf(basis, readMemory(slot, ws, now()).memory, runs.bossEvents(request.token)) });
			},
			// The `call_tower` messages (why=shared) this run took, as the door of an integrator's open reads them (runtools.ts): a local run's queue events, and for an ally run what the sessions its device's runs opened or wrote to
			// said to the tower. The sender is the broker's, the text the sender's own; an ally answer has no event id, so its forward is named by a digest of the answer's id.
			slipEvents: () => {
				const shared = (text: string) => ((f) => f?.kind === "call_tower" && f.why === "shared")(fieldsOf(text));
				if (peer) return runs.allyAnswers(request.token).filter((x) => shared(x.text)).map((x) => ({ fwd: createHash("sha256").update(x.id).digest("hex").slice(0, 16), from: x.from, text: x.text }));
				return readQueue(slot, ws).flatMap((e) => (e.taken?.run === who.id && e.kind === "intercom" && e.from && shared(e.text) ? [{ fwd: e.id, from: e.from, text: e.text }] : []));
			},
			// An integrator is the tower's own main whichever run's slip opened it: one opener (and so one queue) for both kinds of run, and no ally route, so its reports reach the local runs.
			...(l.open ? { openIntegrator: l.open } : {}),
			noteForward: (f: { fwd: string; from: string; to: string[]; text: string }) => { try { core.o.cars?.noteForward(f); } catch (cause) { error("cars", (cause as Error).message); } },
			headAsked: (id: string) => asked(slot, now(), ws, id), openedFor: (session: string) => openedFor(slot, ws, session, now()),
			openedAnywhere: (session: string) => [ws, ...[...services.values()].map((x) => x.record.workspace)].map((w) => openedFor(slot, w, session, now())).find((d) => d !== undefined),
			...(who.team && core.o.ally?.project(who.team) ? { project: core.o.ally.project(who.team)!, shareTickets: core.o.ally.sharesStatus?.(who.team) === true } : {}),
			isTower: async (query: string) => {
				// A tower identity of this server by its id or name, whether or not the broker lists it just now; or any session whose pane is a tower's (a resident tower of the previous build).
				if ([...services.values()].some((x) => x.record.id === query || x.record.name === query)) return true;
				const net = await l.reach!.read(), named = net.sessions.filter((x) => x.id === query || x.name === query);
				return named.some((x) => /^sb-tower-/.test(x.id) || net.ps.find((p) => p.pane_id === x.herdrLocation?.paneId)?.tokens?.sb_role === "tower");
			},
			memory: (margs: Record<string, unknown>) => memoryTool({
				slot, workspace: ws, run: who.id, now, log, bossEvents: () => runs.bossEvents(request.token), intercomEvents: () => runs.intercomEvents(request.token), locale: () => localeOf(core.o.env, slot.stateDir), ...(core.o.auto ? { auto: { on: () => core.o.auto!.view().on, told: (e: Entry) => tellParked(ws, e) } } : {}),
				// The session with this id in the net now: never found by name, since a subagent shows on intercom as `subagent-chat-<id>` (todo #49).
				raiser: async (id: string) => {
					const net = await l.reach!.read(), x = net.sessions.find((s) => s.id === id);
					if (!x) return undefined;
					const pane = net.ps.find((p) => p.pane_id === x.herdrLocation?.paneId), token = pane?.tokens?.sb_role;
					return { id, name: phrase(nameOf(x), 40), role: token === "main" || token === "member" || token === "tower" ? token : "session", ...(x.herdrLocation?.workspace?.label ? { workspace: phrase(x.herdrLocation.workspace.label, 40) } : {}), ...(x.herdrLocation?.tab?.label ? { tab: phrase(x.herdrLocation.tab.label, 40) } : {}), ...((k) => (k ? { kind: k } : {}))(kindOfPane(pane?.tokens)) };
				},
				// The boss's delegate (D14) takes a local run's cards first; the head's are the boss's own tower's.
				...(core.o.waits && who.kind === "local" ? { delegate: (c: Omit<Parameters<LinkWaits["delegateCard"]>[1], "run">) => core.o.waits!.delegateCard(ws, { run: who.id, ...c }) } : {}),
				session: async (query: string) => {
					const net = await l.reach!.read(), named = net.sessions.filter((x) => x.id === query || nameOf(x) === query);
					if (named.length !== 1) throw new Error(`${named.length ? "Several sessions are named" : "No live session is named or has the id"} "${query}"`);
					return { id: named[0]!.id, name: phrase(nameOf(named[0]!), 40) };
				},
			}, margs),
			mainOf, requester: ev.requester,
			// The revive (docs/specs/2026-11-23-tower-revive.md §4): a local run's, never an ally run's (runtools.ts refuses the tool by its kind as well).
			...(!peer && l.revive ? {
				revive: l.revive,
				dead: async () => gatherDead({ stateDir: slot.stateDir, run, now: now(), sessions: () => l.client!.listSessions(), root: sessionsDir(core.o.env), workspace: ws, ...((c) => (c ? { checkout: c } : {}))((await workspaces(run)).find((w) => w.workspace_id === ws)?.worktree?.checkout_path), recovering: now() < core.n.recoverUntil, allNotes: true }),
				missed: async (to: string, text: string) => {
					const row = (await gatherDead({ stateDir: slot.stateDir, run, now: now(), sessions: () => l.client!.listSessions(), root: sessionsDir(core.o.env), workspace: ws, allNotes: true })).find((r) => (r.session === to || r.name === to) && (r.verdict.state === "dead" || r.verdict.state === "quit" || r.verdict.state === "restoring"));
					if (!row) return undefined;
					noteMissed(slot.stateDir, row.file, now(), l.record.name, text);
					return `Not delivered: ${row.name ?? row.session.slice(0, 8)} (session ${row.session.slice(0, 8)}) is ${row.verdict.state}: ${row.verdict.reason}. The message is kept, and its revive handoff carries it; revive it with boss_revive_main {action: "revive", session: "${row.session}", reason} if its work is not done.`;
				},
			} : {}),
		};
		// The call is under way until it answers: a run that ends meanwhile holds the events it may settle until then (runend.ts `callEnded`), and what it settles is kept by the run's id, whose token may be gone by then (MIDRUN-F002).
		const call = runs.callStarted(who.id), extra = { ...(typeof request.toolCallId === "string" ? { toolCallId: request.toolCallId } : {}), ...(typeof request.turn === "string" ? { turn: request.turn } : {}) };
		try {
			if (who.kind === "head") {
				const head = headHost(host, {
					ensureTower: async (workspace) => {
						// The target may have left since the ledger sweep matched it. Never reopen it for a sweep notice.
						if (runs.headNotice(request.token, request.turn, LEDGER_KEY)) return { id: need(workspace).record.id, opened: false };
						const got = await ensure({ workspace });
						return { id: got.id, opened: got.opened };
					},
					openAsk: (d) => openAsk(slot, now(), d), endTry: (id, outcome) => endTry(slot, now(), id, outcome), checkSupersedes: (id) => checkSupersedes(slot, id),
					parkable: async (ws) => headless() && !(services.get(ws) && !services.get(ws)!.stopped) && !(await panes(run, ws)).some((p) => isSessionRole(p.tokens?.sb_role)),
					park: (d) => {
						appendQuiet(slot, d.workspace, { kind: "notice", from: { id: headLive()?.record.id ?? "head", name: "the head tower" }, text: `[parked notice from the head (no one was here when it came) · ask ${d.ask}]\n${d.message}`, at: new Date(now()).toISOString(), messageId: d.key });
						parkAsk(slot, now(), d.ask);
						log.line("head-parked", { workspace: d.workspace, ask: d.ask });
					},
					relay: (turn) => (typeof request.token === "string" && turn !== undefined && runs.bossTaken(request.token, turn) ? `boss:${turn}` : undefined),
					boss: (turn) => (typeof request.token === "string" && turn !== undefined ? runs.bossEvents(request.token).find((e) => e.id === turn)?.text : undefined),
					// The boss's own words in this turn (§2): the event the run's extension reports as the turn's starter, if this run took it as a boss event, or the line the boss typed at the head pane; the model supplies neither.
					auto: (on) => {
						if (!core.o.auto || core.o.unattended?.()) throw new Error(core.o.auto ? UNATTENDED : "auto mode is held by the primary server of this computer"); // an unattended device has no auto mode (§10), as the socket and the GUI say
						const token = request.token, turn = typeof request.turn === "string" ? request.turn : undefined;
						const event = typeof token === "string" && turn !== undefined && runs.bossTaken(token, turn) ? runs.bossEvents(token).find((e) => e.id === turn) : undefined;
						const typed = typeof request.typed === "string" && Number.isInteger(request.seq) ? { text: request.typed, run: who.id, seq: request.seq as number } : undefined;
						return autoAnswer(on, core.o.auto.bossAuto(on, { ...(event ? { event } : {}), ...(typed ? { typed } : {}) }, { session: who.id }));
					},
				} satisfies HeadPort);
				const done = await headTool(head, name, args, extra);
				return (runs.acted(who.id, done.settles ?? []), done);
			}
			const done = await runTool(host, who.kind, name, args, extra);
			// What a tower did in the turn the head's message started is noted on the head's ask (headasks.ts `noteToolCall`).
			if (who.kind === "local" && isAct(name) && typeof request.turn === "string") noteToolCall(slot, now(), ws, readQueue(slot, ws).find((e) => e.id === request.turn), { name, args, details: done.details });
			// What the call says it settled of the events the run took: the run's end hands none of it to another run (runtools.ts `ToolResult.settles`, runend.ts `finish`). A reply answers, for the guard too, the waits-on calls it settled.
			if (who.kind === "local" && name === "tower_reply") ev.replied(done.settles ?? []);
			runs.acted(who.id, done.settles ?? []);
			// An ask the run escalated is the wait router's to answer (BMWR-F006): the run's end sends no receipt for it.
			if (peer && name === "ally_escalate" && typeof (done.details as { ask?: unknown })?.ask === "string") answered.add(who.id, (done.details as { ask: string }).ask);
			// The ask a run answered is spent on the asking computer: a report of a main the run opened must not name it again.
			if (peer && name === "tower_send" && typeof args.inReplyTo === "string") try { answered.add(who.id, args.inReplyTo); dropAsk(slot, ws, peer.device, args.inReplyTo, now()); } catch (cause) { error("ally-route", (cause as Error).message); }
			return done;
		} catch (cause) {
			// The run was released while the call was under way (a /new, an end): nobody is left to read the failure, so the next run does.
			if (!runs.runOf(request.token) && (who.kind === "local" || who.kind === "head")) runs.notice(ws, `${name} failed after your run ended: ${(cause as Error).message}`, `${name}:${phrase((cause as Error).message, 80)}`);
			throw cause;
		} finally { runs.callEnded(call); }
	};

	/**
	 * `run-approve`: a headless run's approval (REV-F002), raised by the server as the run's dialog from what the server holds itself: a local run's `link_request` lines (as `request-open` answered them), or an ally
	 * run's gated tool and arguments. Only the boss answers it (`run-dialog` from a viewer or this computer's page; a run token is refused that command and a paired device never gets it), and his yes is noted as
	 * the one Allow for that run and call id (allows.ts `noteRun`), which the tool's own `run-tool` then uses up. `drop` withdraws one the run no longer waits for.
	 */
	const runApproveFor = runApprover({ runOf: (t) => runs.runOf(t), kids: () => runs.kids(), live: (ws) => services.get(ws), allows: () => core.o.allows });

	// Auto mode and the towers (§6): the waits open when it turns on are parked, and a raiser is told once under `wait_parked`. The head's memory is read under its constant key while no head service stands, as the list reads it, so its parked cards go back (as `gone`) with the rest (AR-F002).
	const targets = (): Target[] => ((ts) => (ts.some((t) => t.head) ? ts : [...ts, { workspace: HEAD_KEY, label: headLabel(localeOf(core.o.env, slot.stateDir)), head: true as const }]))([...services.values()].map((l) => ({ workspace: l.record.workspace, label: l.record.label, ...(isHeadL(l) ? { head: true as const } : {}) })));
	const tellParked = async (workspace: string, entry: Entry): Promise<void> => {
		const raiser = entry.card?.from?.id, reach = services.get(workspace)?.reach;
		if (raiser && reach) await reach.post(raiser, parkedText(entry.id), "wait_parked", "session", false, undefined, undefined, { wait: entry.id });
	};
	const offAuto = core.o.auto?.onSwitch((change) => {
		if (!change.to.on || change.from.on) return;
		try {
			for (const { target, entry } of parkOpen(slot, now(), targets())) if (entry.parkedTold) void tellParked(target.workspace, entry).catch((cause: Error) => error("wait-parked", cause.message));
		} catch (cause) { error("wait-parked", (cause as Error).message); }
	});

	// The boss's waits for the list and the polls' digests (waitlist.ts): the head's memory is read under its constant key, a workspace's under its id.
	const autoView = () => ((v) => ({ on: v?.on === true, ...(v?.since ? { since: v.since } : {}) }))(core.o.auto?.view());
	const listed = (): Target[] => [...services.values()].filter((l) => !l.stopped && !isHeadL(l)).map((l) => ({ workspace: l.record.workspace, label: l.record.label }));
	/** The cards that make a stand-in wait (standin.ts `standinState`): a tower's own, the head's own at the head; the other towers' are only named on the head's (`cardsElsewhere`, AR-D2). An unreadable memory counts none. */
	const cardsFor = (l: Live): number => openCards(waitRows(slot, isHeadL(l) ? HEAD_KEY : l.record.workspace, now(), isHeadL(l)).rows);
	const cardsElsewhere = (): number => listed().reduce((n, t) => n + openCards(waitRows(slot, t.workspace, now(), false).rows), 0);
	const api: Towers = {
		waitList: (only, own) => {
			const h = headLive();
			return waitList({ slot, now, locale: localeOf(core.o.env, slot.stateDir), auto: autoView }, listed(), h ? { at: h.record.workspace } : waitRows(slot, HEAD_KEY, now(), true).rows.length ? {} : undefined, only, own);
		},
		waitDigest: (workspace) => {
			const l = services.get(workspace);
			return l && !l.stopped ? digestOf(waitRows(slot, isHeadL(l) ? HEAD_KEY : workspace, now(), isHeadL(l)).rows, core.o.auto?.view().on === true) : undefined;
		},
		parked: () => parkedRows(slot, now(), targets()),
		...returner(() => ({ slot, now, log, error, targets: targets(), reach: (workspace) => services.get(workspace)?.reach, notice: (workspace, text, key) => runs.notice(workspace, text, key), head: (id) => ((h) => (h?.record.id === id ? h.record.workspace : undefined))(headLive()) })),
		runTool: runToolFor,
		runApprove: runApproveFor,
		servedTowers: () => !readTowerRuns(slot.stateDir).headless ? [] : [...services.values()].flatMap((l) => (l.stopped || isHeadL(l) || l.record.pane || !l.record.cwd ? [] : [{ id: l.record.id, workspace: l.record.workspace, cwd: l.record.cwd }])),
		confirmed: (dialogId, allow) => runs.confirmed(dialogId, allow, (n) => core.o.allows?.noteRun(n)),
		memory: (workspace, json, via) => {
			// The head's constant key reaches head/ whether or not a head service stands (towerstore.ts `HEAD_KEY`).
			if (workspace !== HEAD_KEY && !services.has(workspace)) throw new Error(`The sb server stands in for no tower of workspace ${workspace}`);
			if (json.op === "press" || json.op === "wait-notice") {
				const l = workspace === HEAD_KEY ? headLive() : services.get(workspace);
				if (!l) return Promise.resolve({ status: 409, body: { error: "refused", reason: "The tower service is not running, so nothing can be pressed" } });
				return (json.op === "press" ? pressRequest : lateNotice)({
					slot, now, log, locale: localeOf(core.o.env, slot.stateDir), autoOn: () => core.o.auto?.view().on === true,
					live: async (id) => (await l.reach!.read()).sessions.some((x) => x.id === id),
					send: (to, text, wait) => l.reach!.post(to, text, "wait_card", "session", false, undefined, undefined, { wait }),
					boss: (text) => void runs.boss(l.record.workspace, text, "the boss (wait card)", { press: true }),
					...(core.o.waits ? { linkPress: (card: string, act: string) => core.o.waits!.pressed(workspace, card, act) } : {}),
					successor: (id: string) => rotatedTo(slot.stateDir, id), // a raiser that rotated in its own pane (docs/specs/2026-11-30-boss-rotate.md)
				}, workspace, json, via);
			}
			return memoryRequest(slot, workspace, now(), json, log);
		},
		allyWaiting: (identity) => runs.pokeAllies(identity),
		activate,
		loaded: () => !core.o.enabled() || core.n.loadedAll,
		recovering: () => core.o.enabled() && (!core.n.loadedAll || now() < core.n.recoverUntil),
		ensure,
		async close(workspace) {
			const l = services.get(workspace);
			if (!l) throw new Error(`The sb server stands in for no tower of workspace ${workspace}`);
			// The standing pane is closed only while it is proven the tower's own (a new Herdr may have given its id to a pane of the boss's); an unproven one is left, and the service ends all the same.
			// The pane alone, never the tab (boss 2026-11-27): a split of the boss's there stays, the panes of its ally runs close with their runs (`lose` ends them), and Herdr closes the tab its last pane leaves.
			if (!tabless(l) && (l.seated || (await prove(l)) === "ours")) if (await proven(l)) await run(["pane", "close", l.record.pane]).catch(() => {});
			await lose(l, "closed by the boss");
			return { workspace, id: l.record.id };
		},
		openMain: ({ workspace, request, sender, label, role }) => need(workspace).open!({ request, sender, ...(label ? { label } : {}), ...(role ? { role } : {}) }),
		closeMain: async ({ workspace, query }) => forgetClosed(workspace, await need(workspace).control!.closeMain(query)),
		unitStop: (stop) => unitStop.handle(stop),
		mains,
		async takeover() {
			// A new Herdr server has no tokens and no pane environment: the tabs are looked for (for a minute, since a restore brings them back one by one), and the marks are written again.
			core.n.recoverUntil = now() + (core.o.recoverMs ?? RECOVER_MS);
			// Nothing proven of the panes holds in a new Herdr (a lost session's ids can name the boss's own shells): the look below proves each seat again, and until it does nothing is typed, marked, or woken.
			unseat();
			// Every pane is a fresh shell: the prompt that stood there is gone, and so is the label Herdr kept for it.
			standing.reset();
			// Runs that were live end with outcome `herdr-restart`, and claims are held until this has been processed (the wake protocol, step 2).
			runs.takeoverBegin();
			try {
				if (!core.n.activation) return;
				log.line("towers-takeover", { services: services.size });
				await look();
				for (const l of services.values()) if (l.state === "live") (await publish(l), standing.kick(l.record.workspace));
			} finally {
				await runs.takeoverEnd();
			}
		},
		stateOf: (workspace) => services.get(workspace)?.state,
		// A main closed from the page: its `opened` row goes, unless it carries a stop the box accepted: then the revoker lets it go, with the done audit and the notice, and is asked to sweep now. A row with no stop has neither waiting, and the revoker would never drop it if its device had dispatch again.
		forget(session) {
			let held: OpenedMain[] = [], sweep = false;
			try { held = openedRows().filter((r) => r.main === session); } catch (cause) { error("ally-route", (cause as Error).message); }
			for (const l of services.values()) {
				if (held.some((r) => r.workspace === l.record.workspace && r.stop)) sweep = true;
				else forgetClosed(l.record.workspace, { main: session });
			}
			if (sweep) void revoker.sweep(true);
		},
		owns: (id) => [...services.values()].some((l) => l.record.id === id),
		watchSend: async (workspace, session, text, facts) => ((l) => (l && l.state === "live" && !l.stopped && !isHeadL(l) && l.control ? l.control.notify(session, { text, ...facts }) : Promise.resolve(false)))(services.get(workspace)),
		async viewExisting(ws, holder) {
			await activate();
			const target = (await workspaces(run)).find(w => w.workspace_id === ws);
			if (!target || isSub(target) || isHead(target) || target.tokens?.tower !== holder) throw new Error("The parent workspace has no live tower");
			if (holder === towerId(slot, ws)) {
				while (opening.has(ws)) await opening.get(ws);
				const l = services.get(ws);
				if (l && !l.stopped && l.state === "live" && l.record.id === holder) {
					if (l.record.tab) return l.record.tab;
					if (headless()) {
						const pending = openHeadless(target, l, undefined, true).finally(() => opening.delete(ws));
						opening.set(ws, pending); return (await pending).tab!;
					}
				}
			}
			throw new Error("The parent workspace has no live tower viewer");
		},
		identityOf: (workspace) => ((l) => (l && l.state === "live" && !l.stopped && !isHeadL(l) ? l.record.id : undefined))(services.get(workspace)),
		post: async (workspace, to, text, kind, extra) => ((l) => (l?.reach && !l.stopped ? Promise.all(to.map((id) => l.reach!.post(id, text, kind, "session", false, undefined, undefined, extra))).then((r) => r.every((x) => x.status === "sent")) : false))(services.get(workspace)),
		status: () => [...services.values()].filter((l) => !isHeadL(l)).map(row),
		head: {
			ensure: ensureHead,
			event: async (text, requester, door) => {
				const got = await ensureHead();
				return { workspace: got.workspace, id: runs.boss(got.workspace, text, "the boss", { present: true, ...(door ? { door } : {}), ...(requester ? { requester } : {}) }).id };
			},
			close: async () => {
				const l = headLive();
				return l ? api.close(l.record.workspace) : undefined;
			},
			status: () => {
				const l = headLive();
				return l ? row(l) : undefined;
			},
		},
		runs,
		async prompt(cmd, workspace, pid, answering = false, draft = false) {
			if (cmd === "prompt-poll") {
				const polled = standing.poll(workspace, pid, draft);
				// The boss answers wait cards at this prompt (its poll says so): the tower's wake is held meanwhile (runs.ts `answering`). A prompt that is told to leave holds nothing.
				return polled.ok ? { ...polled, ...api.waitDigest(workspace), ...(runs.answering(workspace, answering && !polled.leave) ? { holding: true as const } : {}) } : polled;
			}
			return cmd === "prompt-leave" ? standing.leave(workspace, pid) : standing.gone(workspace, pid);
		},
		async stop(opts) {
			core.n.stopped = true;
			offAuto?.();
			await Promise.all([standing.stop(), stow.stop()]);
			await runs.stop(opts);
			timers.forEach(clearInterval);
			clearTimeout(core.n.republishTimer);
			core.n.events?.();
			await Promise.all([...services.values()].map((l) => release(l)));
			// The head's folder is bound for as long as this process stands in for it; the record on disk stays.
			for (const l of services.values()) if (isHeadL(l)) unbindDir(slot, l.record.workspace);
		},
	};
	core.o.expose?.(api);
	return api;
}
