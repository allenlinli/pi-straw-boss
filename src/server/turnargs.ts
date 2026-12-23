import type { TurnRequest } from "../lines.ts";
import { parseAfter, parseRange, parseSpan, rangeText, spanText } from "../linetext.ts";
import { tierOf } from "../priority.ts";
import { TURN_BOSS, todoMark } from "../turnmark.ts";
import { LOCK_NAME } from "./trainlock.ts";

// The words of `cli.mjs turn …` (turncli.ts): the usage and the options a turn is asked for with.

export const TURN_USAGE = `usage: cli.mjs turn run --line NAME --what TEXT --est 10-20m [--cap 30m] [--key KEY] [--after 08:00|ENTRY] [--urgent WHY] [--session ID] [--name NAME] -- PROGRAM [ARG...]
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
const FLAGS = new Set(["line", "what", "est", "cap", "key", "after", "urgent", "session", "name"]);
const oneLine = (text: string, max: number) => text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, max);

export interface Asked { line: string; program: string[]; req: TurnRequest }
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
