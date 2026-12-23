import { existsSync, readdirSync } from "node:fs";
import { createCarTodos } from "../cartodo.ts";
import { fileId, handovers, successorOf, todoSnapshot } from "../peertargets.ts";
import { readRecords } from "../roles.ts";
import { sameLink } from "../todo/handed.ts";
import { trainboardDir } from "../train/board.ts";
import { isName } from "../train/spec.ts";
import { listCars, MAX_CAR_NAMES } from "../trainboard.ts";
import { CarTodos, type TodoLife } from "./cartodos.ts";
import { linkEnds } from "./linkends.ts";
import { plain } from "./operatesanitize.ts";

// `cli.mjs train waits` (docs/specs/2026-12-23-car-settle.md, "Moving over"): what the first start of this version does with the todos that wait on a car or a train today. It runs the same two halves as a server and its sessions do
// (cartodos.ts, cartodo.ts) on the cars on disk and a copy of each main's list, with a list that only notes what it is asked. Nothing is written.
// It serves one move only: the first release that carries it is the one after 0.186.0, and the release after that takes it out, with its command in traincmds.ts and cliusage.ts and its cases in tests/car-waits-move.test.ts.

export interface Moved { event: string; todo: number; subject: string; line: string }
export interface WaitsPlan { mains: { session: string; moves: Moved[] }[]; unread: string[] }
type Task = { id: number; uid?: string; subject?: string; status?: string; description?: string; metadata?: Record<string, unknown>; handedOver?: unknown };

/** A copy of a todo list that answers as the ledger would, and notes each change (pi-todo-ledger CONTRACT.md, "Hand a todo over"). */
function copyOf(list: { tasks: Task[] }, moves: Moved[]) {
	const note = (event: string, t: Task, line: unknown) => void moves.push({ event, todo: t.id, subject: String(t.subject).slice(0, 120), line: String(line).slice(0, 300) });
	const answer = (event: string, req: Record<string, unknown>): Record<string, unknown> => {
		const t = list.tasks.find((x) => x.uid !== undefined && x.uid === req.item), open = (x: Task) => x.status === "pending" || x.status === "in_progress";
		if (event === "todo:settle") {
			const released = list.tasks.filter((x) => {
				const links = typeof x.metadata?.waitsOn === "string" ? x.metadata.waitsOn.split(/\s+/) : [], rest = links.filter((l) => !sameLink(l, String(req.link)));
				if (!open(x) || rest.length === links.length) return false;
				x.metadata = { ...x.metadata, waitsOn: rest.join(" ") };
				if (!rest.length) note(event, x, req.line);
				return !rest.length;
			});
			return { ok: true, changed: released.length > 0, released };
		}
		if (event === "todo:follow-up") return (note(event, { id: 0, subject: String(req.subject) }, (req.lines as string[])[0]), { ok: true, changed: true, id: 0 });
		if (!t) return { ok: false, code: "unknown", refusal: "not on this list" };
		if (event !== "todo:hand-over" || !open(t)) return { ok: true, changed: false, id: t.id, status: t.status };
		Object.assign(t, { status: "completed", handedOver: { to: req.to, receipt: req.receipt, line: req.line, at: req.at } });
		note(event, t, req.line);
		return { ok: true, changed: true, id: t.id, status: t.status };
	};
	return (event: string, req: unknown) => { const r = req as Record<string, unknown>; r.out = Promise.resolve(answer(event, r)); };
}

export async function waitsPlan(stateDir: string, now: () => number): Promise<WaitsPlan> {
	let projects: string[] = [];
	try { projects = readdirSync(trainboardDir(stateDir)).filter(isName).sort(); } catch { /* no train yet */ }
	const out: WaitsPlan = { mains: [], unread: [] }, handed = handovers(stateDir);
	const lives = projects.flatMap((project): TodoLife[] => { const { cars, unreadable, truncated } = listCars(stateDir, project, { max: MAX_CAR_NAMES }); if (unreadable.length || truncated) out.unread.push(project); return cars.map(({ name, file, notice }) => ({ project, key: name, file, ...(notice ? { notice } : {}) })); });
	const todos = new CarTodos({ now, book: { todoRead: () => ({ lives, forwards: [] }), updateTodo: () => {} }, successor: (id) => successorOf(id, handed, ""), over: linkEnds(stateDir, () => lives.map((l) => l.file), now) });
	for (const { record } of readRecords(stateDir)) {
		if (record.role !== "main" || record.ended || record.handedOver || !existsSync(record.file)) continue;
		const session = fileId(record.file), list = todoSnapshot(record.file) as { tasks: Task[] } | undefined, moves: Moved[] = [];
		if (!list) continue; // no todo list yet
		const events = { emit: copyOf(list, moves), on: () => () => {} };
		const mine = createCarTodos({ pi: { events, sendMessage: () => {} } as never, me: () => session, importing: () => false, snapshot: () => list, call: async () => ({ ok: true }), say: () => {} });
		await mine.answered(await todos.ask(session, mine.question().links));
		if (moves.length) out.mains.push({ session, moves });
	}
	return out;
}

const WORDS: Record<string, string> = { "todo:hand-over": "is handed over", "todo:settle": "can go on" };
export async function waitsCommand(json: boolean, io: { stateDir: string; now?: () => number; out(text: string): void }): Promise<number> {
	const plan = await waitsPlan(io.stateDir, io.now ?? Date.now), n = plan.mains.length;
	if (json) return (io.out(`${JSON.stringify(plan)}\n`), 0);
	const lines = [`${n} main${n === 1 ? " has" : "s have"} todos to move; nothing is written.${n ? " sb makes these moves once, when each main runs this version, and tells it in one message." : ""}`];
	for (const { session, moves } of plan.mains) lines.push(`main ${session}`, ...moves.map((m) => plain(m.event === "todo:follow-up" ? `  new todo «${m.subject}»: ${m.line}` : `  #${m.todo} «${m.subject}» ${WORDS[m.event]}: ${m.line}`, 500)));
	if (plan.unread.length) lines.push(`Not every car on disk was read for ${plan.unread.join(", ")}: see train notices.`);
	io.out(`${lines.join("\n")}\n`);
	return 0;
}
