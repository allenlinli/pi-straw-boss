import { basename, resolve } from "node:path";
import { resolveExe } from "../exe.mjs";
import { heavyOf } from "../heavy.ts";
import type { Holder as SlotHolder } from "../heavyslots.ts";
import { JITTER_MS, ordinal, POLL_MS, readHeavyConfig } from "../heavyslots.ts";
import { type Attempt, type End, type Entry, type Leader, type Line, lineNames, lineOf, type Ticket, type Turn, type TurnRequest } from "../lines.ts";
import { afterText, forecast, forecastText, frontText, holderText, lineText, leftText, missText, parseAfter, parseRange, parseSpan, pauseText, rangeText, spanText } from "../linetext.ts";
import { tierOf } from "../priority.ts";
import { type Left, openFamily } from "../procs/family.ts";
import { endGroup } from "../procs/group.ts";
import { forgetOwned, noteOwned } from "../procs/killguard.ts";
import { codeOf, type Exit, guardProgram, startProgram } from "../procs/program.ts";
import { startOf } from "../startof.ts";
import { heldTurns, TURN_BOSS, TURN_HELD, TURN_TODO, todoMark } from "../turnmark.ts";
import { awakeStep, type Stamp } from "./awake.ts";
import { type HeavyIo, STOPPED, type Stop, stopOf, takeSlot } from "./heavycli.ts";
import { LOCK_NAME } from "./trainlock.ts";

// `cli.mjs turn run` and `turn list` (docs/specs/2026-12-23-baton.md): the process waits for its turn on a line (lines.ts), runs the program in a group of its own, stops it at its cap, and passes the turn on
// once all the program started is gone (procs/family.ts). What a program that ended by itself left running is waited for a minute at most (LEFT_MS), not at all when it is in a session of its own, and never killed. It exits with the program's code, 124 at the cap, 2 on a usage error, 127 for a program that is not found, 143 when it was stopped. What it says goes to stderr, so the
// program's stdout stays the program's; MonitorCreate reads its progress lines from both. A line that cannot be read or written runs nothing: a turn is the promise that nobody else runs.
// `SB_TURN_HELD` names the turns a program runs in (`box2:<entry>`): a `turn run` for one of those lines inside it runs at once, since it would wait for itself. It counts only while that turn stands: a server or
// a session started inside a turn carries the name on after it.

export const CAPPED = 124;
const TELL_MS = 60_000, GRACE_MS = 4_000, TICK_MS = 1_000, PASS_MS = 3_000, FIRST_LOOK_MS = 250, LOOK_MS = 5_000;
/** How long, in awake time, a turn waits for what its program left running; it says so 6 times meanwhile, since a monitor without output is stopped. */
const LEFT_MS = 60_000;
/** The signals somebody else ends a program with. One it brings on itself (SIGSEGV, SIGABRT) is its own end, as an exit code is. */
const KILLED = new Set<NodeJS.Signals>(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGQUIT"]);
export interface TurnIo extends HeavyIo { /** For tests: sends a signal to a group of the program. */ send?(target: number, signal: NodeJS.Signals): void; /** For tests: LEFT_MS. */ leftMs?: number }

const USAGE = `usage: cli.mjs turn run --line NAME --what TEXT --est 10-20m [--cap 30m] [--key KEY] [--after 08:00|ENTRY] [--urgent WHY] [--session ID] [--name NAME] -- PROGRAM [ARG...]
       cli.mjs turn list [--line NAME] [--json]
  --line     the resource: 1 to 32 of a-z, 0-9 and -; the first turn makes the line
  --est      how long the program takes, as a range (10-20m, 90s-5m, 1-2h) or one figure
  --cap      where the program and all it started are stopped, counted from its start (default: 1.5 times the high end);
             what a program that ended by itself left running is not stopped, and holds the turn for a minute at most
             a stop ends a local ssh, not what it runs on the other machine: use ssh -tt, or a timeout there equal to the cap
  --key      names a repeated job: its actual times are kept under it, and its place for 15 minutes (default: --what)
  --after    not before a time of day or a date and time, or after another entry (its id in turn list); others pass meanwhile
  --urgent   goes to the front, behind the running turn; the reason is shown in turn list
exit: the program's own, 124 at the cap, 2 usage, 127 program not found, 143 stopped
`;
const usage = (io: TurnIo, why: string) => (io.err(`${why}\n${USAGE}`), 2);
const FLAGS = new Set(["line", "what", "est", "cap", "key", "after", "urgent", "session", "name"]);
const oneLine = (text: string, max: number) => text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, max);
/** The program as a shell command, for the heavy detector. Plain words stay bare: the rules of `capacity.heavy` see no quoted ones. */
const quoted = (program: readonly string[]) => program.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", `'\\''`)}'`)).join(" ");
const realSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

interface Asked { line: string; program: string[]; req: TurnRequest }
/** The words after `turn run`; or what is wrong with them. */
export function parseRun(argv: readonly string[], env: NodeJS.ProcessEnv, now: number): Asked | string {
	const flags: Record<string, string> = {};
	let i = 0;
	for (; i < argv.length && argv[i] !== "--"; i += 2) {
		const m = /^--([a-z]+)$/.exec(argv[i]!);
		if (!m || !FLAGS.has(m[1]!)) return `unknown option ${argv[i]}`;
		if (argv[i + 1] === undefined || argv[i + 1] === "--") return `${argv[i]} needs a value`;
		flags[m[1]!] = argv[i + 1]!;
	}
	const program = argv.slice(i + 1), { line = "" } = flags, what = oneLine(flags.what ?? "", 120), key = oneLine(flags.key ?? what, 80);
	if (!LOCK_NAME.test(line)) return "turn run needs --line, 1 to 32 of a-z, 0-9 and -";
	if (!what || !key) return "turn run needs --what: a few words on what runs";
	const est = parseRange(flags.est ?? "");
	if (!est) return "turn run needs --est, a range such as 10-20m";
	const cap = flags.cap === undefined ? Math.round(est.high * 1.5) : parseSpan(flags.cap);
	if (cap === undefined) return `--cap ${flags.cap} is not a time such as 30m`;
	if (cap < est.low) return `--cap ${spanText(cap)} is under the estimate ${rangeText(est)}: the program would always be stopped`;
	const after = flags.after === undefined ? undefined : parseAfter(flags.after, now);
	if (flags.after !== undefined && !after) return `--after ${flags.after} is neither a time such as 08:00 or 2026-12-24T08:00 nor an entry's id`;
	const urgent = flags.urgent === undefined ? undefined : oneLine(flags.urgent, 200);
	if (urgent === "") return "--urgent needs its reason";
	if (!program.length) return "turn run needs a program after --";
	const mark = todoMark(env), todo = mark?.uid ?? (mark ? undefined : env.SB_TODO), title = oneLine(mark?.title ?? "", 120); // a main's todo in progress, or the one a subagent was launched for
	const session = flags.session || env.PI_SUBAGENT_ID || env.PI_INTERCOM_SESSION_ID || env.PI_SESSION_ID || "terminal", name = oneLine(flags.name ?? env.PI_SUBAGENT_NAME ?? "", 80), slot = Number(env.SB_HEAVY_HELD);
	return {
		line, program,
		req: {
			what, key, session: session.slice(0, 200), est, cap, tier: tierOf(mark ? mark.tier : env.SB_TIER), head: oneLine(program[1] === "-c" ? program[2] ?? "" : program.join(" "), 80), ...(name ? { name } : {}), ...(after ? { after } : {}), ...(urgent ? { urgent } : {}),
			...(env[TURN_BOSS] ? { boss: true as const } : {}), ...(todo ? { todo: todo.slice(0, 100) } : {}), ...(title ? { title } : {}), ...(Number.isSafeInteger(slot) && slot > 0 ? { slot: { k: slot, ...(env.SB_HEAVY_ID ? { id: env.SB_HEAVY_ID } : {}) } } : {}),
		},
	};
}

export async function runTurn(argv: string[], io: TurnIo): Promise<number> {
	const now = io.now ?? Date.now, [sub, ...rest] = argv, open = (name: string) => lineOf(io.stateDir, name, io.env, now);
	if (sub === "list") return list(rest, io, open, now());
	if (sub !== "run") return usage(io, sub === undefined ? "turn needs run or list" : `unknown command turn ${sub}`);
	const asked = parseRun(rest, io.env, now());
	if (typeof asked === "string") return usage(io, asked);
	const { program, req } = asked;
	// A program nobody can start waits for no turn. A path may be made by a turn ahead of this one, so it is looked for at its own; a relative one is meant from here.
	if (/[\\/]/.test(program[0]!)) program[0] = resolve(io.cwd ?? process.cwd(), program[0]!);
	else try { resolveExe(program[0]!, { env: io.env }); } catch (error) { return (io.err(`${(error as Error).message}\n`), 127); }
	const stop = stopOf(io), outer = heldTurns(io.env).find((t) => t.startsWith(`${asked.line}:`))?.slice(asked.line.length + 1);
	let ticket: Ticket, line: Line;
	try {
		line = open(asked.line);
		if (outer && line.look().holders.some((h) => h.entry?.id === outer)) {
			io.err(`sb: this already runs inside a turn on ${asked.line}, so it starts at once\n`);
			return await inTurn(undefined, asked, io, stop) as number;
		}
		if (req.after && "entry" in req.after && !line.stands(req.after.entry)) io.err(`sb: no entry ${req.after.entry} waits or runs, so nothing is waited for\n`);
		const entered = await settle(() => line.enter(req), Infinity, stop);
		if (!entered) return STOPPED;
		ticket = entered;
	} catch (error) {
		return broken(io, asked.line, error);
	}
	const hint = missText(line.past(), req.key, req.est);
	if (ticket.back) io.err(`sb: back in its earlier place on ${asked.line}\n`);
	if (hint) io.err(`sb: ${hint}\n`);
	for (;;) {
		const turn = await waitTurn(ticket, asked, io, stop);
		if (!turn) {
			ticket.leave();
			io.err(`sb: stopped while waiting for ${asked.line}; the place stands 15 minutes for the same session and key\n`);
			return STOPPED;
		}
		const code = await inTurn(turn, asked, io, stop);
		if (code === "back") {
			io.err(`sb: stopped before the program started; the place on ${asked.line} stands 15 minutes for the same session and key\n`);
			return STOPPED;
		}
		if (code !== "lost") return code;
		io.err(`sb: this process stood still and its turn on ${asked.line} went on; the program did not start and waits again\n`);
	}
}
const broken = (io: TurnIo, line: string, error: unknown) => (io.err(`sb: the line ${line} cannot be read or written (${(error as Error).message}), so the program does not run\n`), 1);

/** Repeats a change of the line while another process is in its step, which lasts a few file calls; undefined after `ms`, or once this process is told to end. */
async function settle<T>(change: () => T | undefined, ms: number, stop?: Stop): Promise<T | undefined> {
	for (const end = performance.now() + ms; ;) {
		const done = change();
		if (done !== undefined) return done;
		if (stop?.came() || performance.now() >= end) return undefined;
		await realSleep(15 + Math.random() * 35);
	}
}

/** Looks every 2 s until the turn has come; undefined when this process is told to end first. Says its place at once, when it changes, and once a minute. */
async function waitTurn(ticket: Ticket, { line }: Asked, io: TurnIo, stop: Stop): Promise<Turn | undefined> {
	const now = io.now ?? Date.now, sleep = io.sleep ?? realSleep;
	for (let told = -Infinity, was = ""; ;) {
		let a: Attempt | undefined, text: string, is: string;
		try {
			a = ticket.try();
			if (a.turn) return a.turn;
			const { look, wake } = a, me = look.waiters.find((w) => w.entry.id === ticket.entry.id), ran = ranOf(now()), front = look.waiters.find((w) => !w.kept && !w.unmet);
			text = [
				`waiting for ${line}: ${ordinal(a.place)} of ${a.waiting}`, pauseText(look, now()), me?.unmet && ticket.entry.after ? afterText(ticket.entry.after, look, now()) : undefined, wake ? "the computer just woke, so no turn passes for a minute" : undefined,
				...look.holders.map((h) => `now: ${holderText(h, ran)}`), !look.holders.length && front && front !== me ? `next: «${front.entry.what}»` : undefined, forecastText(forecast(look, now(), ran).get(ticket.entry.id)),
			].filter(Boolean).join(" · ");
			is = [a.place, Boolean(look.pause), Boolean(me?.unmet), Boolean(wake)].join();
		} catch (error) {
			text = is = `waiting for ${line}: the line cannot be read or written (${(error as Error).message}); looking again`;
		}
		if (!a?.busy && (is !== was || now() - told >= TELL_MS)) (was = is, told = now(), io.err(progress(text)));
		await Promise.race([a?.busy ? realSleep(15 + Math.random() * 35) : sleep(POLL_MS + Math.floor(Math.random() * JITTER_MS)), stop.asked]);
		if (stop.came()) return undefined;
	}
}
/** A line pi's MonitorCreate reads as the command's progress. */
const progress = (message: string) => `${JSON.stringify({ progress: { message } })}\n`;
const ranOf = (now: number) => (e: Entry) => (e.startedAt === undefined ? undefined : Math.max(0, now - e.startedAt));

/** The awake time since it was made, and a promise that resolves once it reaches `cap`. */
function capClock(cap: number, now: () => number) {
	const stamp = (): Stamp => ({ wall: now(), mono: performance.now() });
	let last = stamp(), awake = 0, timer: NodeJS.Timeout | undefined;
	const count = () => { const at = stamp(); awake += awakeStep(last, at, TICK_MS); last = at; return awake; };
	const reached = new Promise<void>((done) => {
		const next = () => void (timer = setTimeout(() => (count() >= cap ? done() : next()), Math.max(1, Math.min(TICK_MS, cap - awake))));
		next();
	});
	return { reached, count, stop: () => clearTimeout(timer) };
}

/** Runs the program inside its turn: its heavy slot when it needs one, its cap, the end of all it started, and the turn passed on. `lost`: the turn went on while this process stood still, and nothing ran; `back`: this process was
 * told to end before the program started, and the place is kept. No `turn`: the program runs inside an outer one. */
async function inTurn(turn: Turn | undefined, { line, program, req }: Asked, io: TurnIo, stop: Stop): Promise<number | "lost" | "back"> {
	const now = io.now ?? Date.now;
	const change = async (what: () => unknown) => { try { return await settle(what, PASS_MS) !== undefined; } catch { return false; } };
	const pass = async (how: End, ms?: number, behind?: readonly Left[]) => { if (turn && !(await change(() => turn.end(how, ms, behind)))) await change(() => turn.leave(how, ms, true)); }; // a turn that cannot be passed on is freed as a dead one's is
	const back = async () => { if (turn) await change(() => turn.back()); return "back" as const; };
	const slot = await slotFor(program, line, req, io, stop);
	if (slot === "stopped") return back();
	const { held, lent, caps } = slot, k = held ?? lent;
	const noted = new Set<number>();
	try {
		const p = await startProgram(program, {
			cwd: io.cwd ?? process.cwd(), platform: io.platform, err: io.err, gate: true,
			env: { ...io.env, ...Object.fromEntries(caps?.set ?? []), ...(turn ? { [TURN_HELD]: [...heldTurns(io.env).filter((t) => !t.startsWith(`${line}:`)), `${line}:${turn.id}`].join(" ") } : {}), [TURN_BOSS]: undefined, [TURN_TODO]: undefined, ...(k ? { SB_HEAVY_HELD: String(k.k), SB_HEAVY_ID: k.id } : {}) },
		});
		if (typeof p === "number") return (held?.release(), await pass("failed"), p);
		noted.add(p.pid);
		const leaderOf = (pid: number): Leader => { const started = startOf(pid); return { pid, ...(started ? { started } : {}) }; }, leader = leaderOf(p.pid), guard = p.group ? guardProgram(leader) : undefined;
		const drop = async () => { p.drop(); await endGroup(p.child, { group: p.group, graceMs: GRACE_MS, sleep: realSleep }); await Promise.race([p.exited, realSleep(500)]); guard?.ended(); };
		let over = false, written = JSON.stringify({ groups: [] });
		/** The program's own end; what it started may run on, till `passBy` at most. */
		let own: { exit: Exit; code: number; ms: number; passBy?: number } | undefined;
		/** What others must know of the running program, and of its end even if this process is killed meanwhile. */
		const facts = () => (own ? { end: endOf(own.code), ran: Math.round(own.ms), ...(own.passBy === undefined ? { groups: family!.groups() } : { groups: family!.groups("near"), behind: family!.left(), passBy: own.passBy }) } : { groups: family!.groups() });
		const write = () => { const f = facts(), text = JSON.stringify(f); if (text === written) return true; if (turn && !turn.note(f)) return undefined; written = text; return true; };
		const family = p.group ? openFamily({
			...leader, held: () => p.child.exitCode === null && p.child.signalCode === null, ...(io.send ? { send: io.send } : {}),
			looked() {
				guard?.tell(family!.known());
				for (const { pid, started } of family!.groups()) if (started && !noted.has(pid)) (noted.add(pid), noteOwned(pid)); // only a test run keeps note
				try { write(); } catch { /* the next look writes it */ }
			},
		}) : undefined;
		try {
			if (turn) {
				let begun: "ok" | "lost" | undefined;
				try { begun = await settle(() => turn.starts(leader, guard?.pid === undefined ? undefined : leaderOf(guard.pid)), Infinity, stop); } catch (error) { return (await drop(), held?.release(), await pass("failed"), broken(io, line, error)); }
				if (begun !== "ok") {
					await drop();
					held?.release();
					return begun === "lost" ? "lost" : back();
				}
			}
			const clock = capClock(req.cap, now);
			io.err(progress(`${line}: «${req.what}» runs, ${rangeText(req.est)}, cap ${spanText(req.cap)}`)); // or a monitor would go on showing its place
			p.go();
			const most = io.leftMs ?? LEFT_MS, rest = () => Math.max(0, Math.min(req.cap, own!.ms + most) - clock.count()), near = () => family!.left().filter((x) => !x.apart);
			/** `killed`: somebody ended the program with a signal, and what it started still runs. */
			const ended = (async (): Promise<"ended" | "killed"> => {
				const exit = await p.exited;
				if (over) return "ended";
				own = { exit, code: exit.error ? 1 : codeOf(exit), ms: clock.count() };
				if (exit.signal && KILLED.has(exit.signal)) return !family || (await family.gone(300)) ? "ended" : "killed";
				held?.release(); // as `heavy run` does: what a program leaves running keeps no slot
				own.passBy = now() + rest();
				if (family && turn) await waitForLeft(); // inside an outer turn there is none to pass on: that one waits
				return "ended";
			})();
			/** Waits for what the program left running, but for what is in a session of its own, until LEFT_MS passed or the cap came. */
			async function waitForLeft() {
				await family!.look();
				let quiet = await family!.quiet(300);
				if (over) return;
				const apart = family!.left().filter((x) => x.apart), said = `the program ended with ${own!.code}`;
				if (!quiet || apart.length) await change(write);
				if (apart.length) io.err(`sb: ${said} and left running, in a session of its own: ${leftText(apart)}; ${line} does not wait for that\n`);
				if (!quiet && !over) io.err(`sb: ${said} and left running: ${leftText(near())}; ${line} passes on when that ends, in ${spanText(rest())} at the latest\n`);
				while (!quiet && !over && rest() > 0) {
					io.err(progress(`${line}: ${said} · still running: ${leftText(near())} · passes on in ${spanText(rest())} at the latest`));
					quiet = await family!.quiet(Math.min(rest(), most / 6), 100, LOOK_MS);
				}
			}
			// What it starts in groups of its own is seen while the process that started it still runs.
			void (async () => { for (let ms = FIRST_LOOK_MS; family && !own; ms = Math.min(ms * 2, LOOK_MS)) { await Promise.race([new Promise<void>((done) => setTimeout(done, ms).unref()), ended]); if (over || own) return; await family.look(); } })();
			const first = await Promise.race([ended, stop.asked.then(() => "stopped" as const), clock.reached.then(() => "cap" as const)]), ms = clock.count(), done = own;
			over = true;
			clock.stop();
			let gone = true;
			if (first !== "ended" && !(first === "cap" && done?.passBy !== undefined)) { // a program that ended by itself before its cap keeps what it left
				if (first === "cap") io.err(`sb: «${req.what}» reached its cap of ${spanText(req.cap)} and is stopped\n`);
				if (first === "killed") io.err(`sb: the program was ended by ${done!.exit.signal}, so what it left running is stopped: ${leftText(family!.left())}\n`);
				if (family) gone = await family.end(GRACE_MS); else await endGroup(p.child, { group: false, graceMs: GRACE_MS, sleep: realSleep });
				await Promise.race([p.exited, realSleep(500)]);
			}
			held?.release();
			if (done?.exit.error) io.err(`could not start ${program[0]}: ${done.exit.error.message}\n`);
			const how: End = done ? endOf(done.code) : first === "cap" ? "cap" : "stopped", ran = done?.ms ?? ms;
			if (gone) {
				const behind = done?.passBy === undefined || !family ? [] : family.left(), stay = behind.filter((x) => !x.apart);
				guard?.ended();
				await pass(how, ran, behind);
				if (stay.length && turn) io.err(`sb: ${line} passed on; still running, and not stopped: ${leftText(stay)}\n`);
			}
			else (turn && (await change(() => turn.leave(how, ran))), io.err(`sb: part of «${req.what}» does not end${turn ? `; ${line} passes on once it does` : ""}\n`)); // the guard tries again when this process ends
			return done?.code ?? (first === "cap" ? CAPPED : STOPPED);
		} finally {
			over = true;
			for (const pid of noted) forgetOwned(pid);
		}
	} finally {
		held?.release();
	}
}
const endOf = (code: number): End => (code === 0 ? "done" : "failed");

/** The heavy slot of a program that needs one, waited for inside its turn. A command that waits for this same line may hold a slot it does not use (`npm run build && … turn run`): when none is free the program runs on that one, since the
 * two would wait for each other for good. Its holder starts nothing before this turn ends. */
async function slotFor(program: readonly string[], line: string, req: TurnRequest, io: TurnIo, stop: Stop) {
	if (io.env.SB_HEAVY_HELD) return {};
	const found = (() => { try { return heavyOf(quoted(program), readHeavyConfig(io.stateDir).rules); } catch { return undefined; } })();
	if (!found) return {};
	const waits = lineOf(io.stateDir, line, io.env, io.now), lend = (holders: readonly SlotHolder[]) => { try { return waits.look().waiters.map((w) => (w.kept ? undefined : w.entry.slot)).find((s) => s && holders.some((h) => h.k === s.k && h.id === s.id)); } catch { return undefined; } };
	return takeSlot(program, { class: found.class, tier: req.tier, session: req.session, name: req.name ?? "", label: `${basename(io.cwd ?? process.cwd())} ${found.program}`.trim(), ...(req.boss ? { bypass: "boss" as const } : {}), lend }, { ...io, out: io.err }, stop);
}

function list(argv: readonly string[], io: TurnIo, open: (name: string) => Line, now: number): number {
	let only: string | undefined, json = false;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--json") json = true;
		else if (argv[i] === "--line" && LOCK_NAME.test(argv[i + 1] ?? "")) only = argv[++i];
		else return usage(io, argv[i] === "--line" ? "--line needs a line's name" : `unknown option ${argv[i]}`);
	}
	const ran = ranOf(now), rows = (only !== undefined ? [only] : lineNames(io.stateDir)).map((name) => { const line = open(name); return { look: line.look(), past: line.past() }; });
	if (json) {
		const out = rows.map(({ look, past }) => { const times = forecast(look, now, ran); return { ...look, waiters: look.waiters.map((w) => ({ ...w, forecast: times.get(w.entry.id) ?? null })), past }; });
		io.out(`${JSON.stringify({ at: now, lines: out })}\n`);
	} else io.out(rows.map(({ look, past }) => lineText(look, past, now, ran)).join("") || "no lines yet: cli.mjs turn run makes one\n");
	return 0;
}
