import { createHash } from "node:crypto";
import { type CarFile, type CarState, type CarTodo, endOf, type NoticeRecord, noticeStatus, type StateEntry } from "../train/cars.ts";
import { isCode, shortCode } from "../train/spec.ts";
import type { CarBook, ForwardRecord } from "./carbook.ts";
import { iso } from "./phrase.ts";

// The sender's todo follows its car (docs/specs/2026-12-23-car-settle.md): from the receipt it is handed over, a return opens it again, a landing settles it, and what the sender still does comes back as a new todo. The car book says what is due
// (`carMoves`, pure); the session that holds the todo writes it in its own ledger, because no other process writes a session's file, and says so (`cars-moved`). It asks with the `cars-rows` it sends every 15 s anyway, so a restart or a lost
// answer only means that the same move is offered again: every move is safe to repeat, and is kept beside the car's notices once it is done.

/** One life of a car as the moves are read from it, with the key it has in the book. */
export interface TodoLife { project: string; key: string; file: CarFile; notice?: NoticeRecord }
export type MoveEvent = "todo:hand-over" | "todo:reopen" | "todo:settle" | "todo:follow-up";
/** One write a session asks its ledger for. `item` is the todo's uid; without one, `find` says how the session tells which todo went with the car. `own`: the session sent the car itself, so a list without the todo has lost it. */
export interface Move { id: string; event: MoveEvent; item?: string; find?: { link: string; tickets: string[] }; own?: true; /** The sender was told of this state already, so sb says what it moved. */ late?: true; fields: Record<string, unknown> }
type Step = CarState | "then";
interface Due { move: Move; holder: string; step: Step; lives: TodoLife[] }

/** How long a notice waits for the todo to move first, so that its words can name it. */
export const HOLD_MS = 60_000;
/** A session that asked within this time moves its own todos. */
const ASKED_MS = 60_000;
/** After a start the sessions have not asked yet: a notice waits this long for the first ask. */
const FIRST_ASK_MS = 30_000;
const KNOWN_MS = 15_000;

export const carLinkOf = (file: CarFile) => `car:${file.car.head}`;
const recordOf = (life: TodoLife): CarTodo => life.notice?.todo ?? { done: {} };
const uidOf = (life: TodoLife) => recordOf(life).uid ?? life.file.todo;
const received = (life: TodoLife) => life.file.states.find((s) => s.state === "received");
const cameBack = (life: TodoLife) => { const end = endOf(life.file); return end && end.state !== "landed" ? end : undefined; };
const time = (at: string) => Date.parse(at);
const trainOf = (file: CarFile, entry?: StateEntry) => { const code = entry?.carrier ?? file.states.find((s) => s.state === "received")?.train; return isCode(code) ? shortCode(code) : "?"; };
const nameOf = (file: CarFile) => `car ${file.car.tickets[0] ?? "?"} (${file.car.head.slice(0, 9)})`;
const landedLine = (entry: StateEntry) => `landed ${typeof entry.version === "string" ? entry.version : "without a new release"} @ ${String(entry.commit).slice(0, 9)}`;

/** A slip the integrator has not answered yet. The same sender's later slip for the same branch takes its place. */
function unanswered(uid: string, lives: readonly TodoLife[], forwards: readonly ForwardRecord[]): boolean {
	return forwards.some((f) => f.slips.some((s) => s.todo === uid && !s.over && !s.problems?.length
		&& !lives.some((l) => l.file.app === s.app && l.file.car.branch === s.branch && time(l.file.states.at(-1)!.at) >= f.at)
		&& !forwards.some((g) => g.at > f.at && g.from === f.from && g.slips.some((x) => x.app === s.app && x.branch === s.branch))));
}

/** Every move that is due and not done, in the order a todo goes through them. */
export function carMoves(lives: readonly TodoLife[], forwards: readonly ForwardRecord[]): Due[] {
	const out: Due[] = [], groups = new Map<string, TodoLife[]>();
	const add = (step: Step, event: MoveEvent, of: TodoLife[], fields: Record<string, unknown>, o: { item?: string; holder?: string } = {}) => {
		const life = of.at(-1)!, { file, notice } = life, told = step !== "then" && of.some((l) => noticeStatus(l.notice, step).kind !== "pending");
		const id = createHash("sha256").update(JSON.stringify([event, o.item ?? "", ...of.map((l) => [l.project, l.key, l.file.states.map((s) => s.at)])])).digest("hex").slice(0, 24);
		out.push({ step, lives: of, holder: o.holder ?? notice?.todo?.holder ?? file.coordinator, move: { id, event, ...(o.item ? { item: o.item } : step === "then" ? {} : { find: { link: carLinkOf(file), tickets: file.car.tickets } }), ...(told ? { late: true as const } : {}), fields } });
	};
	const handOver = (of: TodoLife[], item?: string) => {
		const last = of.reduce((a, b) => (time(received(b)!.at) > time(received(a)!.at) ? b : a)), entry = received(last)!, trains = [...new Set(of.map((l) => trainOf(l.file)))];
		add("received", "todo:hand-over", of, { to: of.map((l) => carLinkOf(l.file)).join(" "), receipt: `received by ${entry.by.name} (${entry.by.session})`, line: `train ${trains.join(", ")}, ${of.map((l) => nameOf(l.file)).join(", ")}`, at: entry.at }, item ? { item } : {});
	};
	const reopen = (life: TodoLife, end: StateEntry, item?: string) => add(end.state, "todo:reopen", [life], { link: carLinkOf(life.file), reason: `${end.state}: ${String(end.reason)}`, at: end.at }, item ? { item } : {});

	for (const life of lives) {
		const uid = uidOf(life), done = recordOf(life).done, back = cameBack(life), end = endOf(life.file);
		if (uid && uid !== "none") groups.set(uid, [...(groups.get(uid) ?? []), life]);
		else if (!uid && back && !done[back.state]) reopen(life, back);
		else if (!uid && !end && received(life) && !done.received) handOver([life]);
	}
	for (const [uid, all] of groups) {
		const riding = all.filter((l) => received(l) && !cameBack(l)), backs = all.flatMap((l) => cameBack(l) ?? []);
		// One return for each trip of a car, whatever is said of it later.
		for (const life of all) { const back = cameBack(life); if (back && !recordOf(life).done[back.state]) reopen(life, back, uid); }
		// The todo goes when the last of its cars is in, and after a return only with a car that was sent since.
		const lastBack = Math.max(-Infinity, ...backs.map((s) => time(s.at)));
		if (riding.some((l) => !recordOf(l).done.received) && riding.some((l) => time(l.file.sent ?? received(l)!.at) > lastBack) && !unanswered(uid, lives, forwards)) handOver(riding, uid);
		for (const life of riding) {
			const end = endOf(life.file);
			if (end && !recordOf(life).done.landed) add("landed", "todo:settle", [life], { link: carLinkOf(life.file), line: landedLine(end), at: end.at }, { item: uid });
		}
	}
	for (const life of lives) {
		const end = endOf(life.file), steps = life.file.then ?? [];
		if (end?.state !== "landed" || !steps.length || recordOf(life).done.then) continue;
		add("then", "todo:follow-up", [life], { link: carLinkOf(life.file), ...followUp(life.file, end) }, { holder: life.file.coordinator });
	}
	return out;
}
/** What the sender still does after a landing, as a new todo. */
export function followUp(file: CarFile, end: StateEntry): { subject: string; lines: string[] } {
	return { subject: `After ${file.car.tickets[0] ?? file.car.branch} landed: ${(file.then ?? [])[0]}`.slice(0, 200), lines: [`${file.app} ${landedLine(end)}, train ${trainOf(file, end)}`, ...(file.then ?? [])] };
}

/** What a session says of one move it made. `none`: no todo of its list went with the car. `moved`: the todo is with that session now. `final`: the ledger's word that nothing is left to do. */
export interface MoveReport { ok?: boolean; id?: number; uid?: string; none?: boolean; moved?: string; final?: string }
const word = (v: unknown, max = 128) => (typeof v === "string" && /^[\w.:#-]+$/.test(v) ? v.slice(0, max) : undefined);

export interface TodosDeps {
	book: Pick<CarBook, "todoRead" | "updateTodo">;
	now(): number;
	/** The session a coordinator's work went on to; the coordinator itself when none. */
	successor(id: string): string | Promise<string>;
	/** A move was made: the notices look again. */
	kick?(): void;
	log?(event: string, facts: Record<string, string | number | boolean>): void;
}
/** How a notice goes to a session that moves its own todos: not yet, not at all, as a note for its next turn, or as a wake; with what follows the notice's own line. */
export type Voice = { wait: true } | { quiet: true } | { note: boolean; next: string };

export class CarTodos {
	private readonly d: TodosDeps;
	private readonly since: number;
	private readonly asked = new Map<string, number>();
	private readonly heirs = new Map<string, { at: number; id: string }>();
	constructor(deps: TodosDeps) { this.d = deps; this.since = deps.now(); }

	private due(): Due[] { const { lives, forwards } = this.d.book.todoRead(); return carMoves(lives, forwards); }
	private async heir(id: string): Promise<string> {
		const now = this.d.now(), known = this.heirs.get(id);
		if (known && now - known.at < KNOWN_MS) return known.id;
		const next = await this.d.successor(id);
		this.heirs.set(id, { at: now, id: next });
		return next;
	}
	/** Whether this session moves its own todos: it asked for its moves a moment ago. */
	settles(session: string): boolean { return this.d.now() - (this.asked.get(session) ?? -Infinity) < ASKED_MS; }
	/** Whether it is too early after a start to say that a session does not. */
	early(): boolean { return this.d.now() - this.since < FIRST_ASK_MS; }

	/** The moves of one session, and which of the cars its todos wait on have landed. `links` are the `car:` links of its open todos. */
	async ask(session: string, links: unknown): Promise<{ moves: Move[]; landed: { link: string; line: string; at: string }[] }> {
		const now = this.d.now();
		this.asked.set(session, now);
		for (const [id, at] of this.asked) if (now - at > ASKED_MS) this.asked.delete(id);
		const moves: Move[] = [];
		for (const { holder, move } of this.due()) if (holder === session || (await this.heir(holder)) === session) moves.push(holder === session ? { ...move, own: true } : move);
		const wanted = (Array.isArray(links) ? links : []).filter((l): l is string => typeof l === "string" && /^car:[a-f\d]{7,40}$/.test(l)).slice(0, 200);
		const landings = wanted.length ? this.d.book.todoRead().lives.flatMap(({ file }) => { const end = endOf(file); return end?.state === "landed" ? [{ head: file.car.head, end }] : []; }) : [];
		return { moves, landed: wanted.flatMap((link) => { const hit = landings.filter((l) => l.head.startsWith(link.slice(4))); return hit.length && hit.every((l) => l.head === hit[0]!.head) ? [{ link, line: landedLine(hit[0]!.end), at: hit[0]!.end.at }] : []; }) };
	}
	/**
	 * What came of one move. It takes a session's word without its secret, like the read it answers: the word can only end the offer of a move of a car this session (or the one it took over from) sent, and no notice of a return rests on it.
	 */
	async moved(session: string, id: unknown, said: MoveReport): Promise<boolean> {
		const due = this.due().find((x) => x.move.id === id);
		if (!due || (due.holder !== session && (await this.heir(due.holder)) !== session)) return false;
		const to = word(said.moved), uid = word(said.uid);
		// Another session's list has it now, and is asked there. A todo in the pool has no list.
		if (to && to !== "pool" && to !== due.holder) this.change(due.lives, (r) => { r.holder = to; });
		else {
			const at = iso(this.d.now()), how = said.none ? "none" : said.ok ? "moved" : (word(said.final, 40) ?? to ?? "ended");
			this.change(due.lives, (r) => {
				if (due.move.find) r.uid = said.none || !uid ? "none" : uid;
				r.done[due.step] = { at, how, ...(Number.isSafeInteger(said.id) ? { id: said.id! } : {}) };
			});
		}
		this.d.log?.("cars-todo", { session: session.slice(0, 8), event: due.move.event, how: to ? `moved to ${to.slice(0, 8)}` : said.none ? "none" : said.ok ? "done" : String(said.final ?? "ended").slice(0, 40) });
		this.d.kick?.();
		return true;
	}
	private change(lives: readonly TodoLife[], fn: (r: CarTodo) => void): void { for (const l of lives) this.d.book.updateTodo(l.project, l.key, l.file.states.at(-1)!, fn); }

	/** Nobody holds a list any more (its session wrapped): what is due of this life is over. */
	close(entry: StateEntry, how: string): void {
		for (const due of this.due()) if (due.lives.some((l) => l.file.states.includes(entry))) this.change(due.lives, (r) => { r.done[due.step] = { at: iso(this.d.now()), how }; });
	}
	/** Whether the steps after this landing still have to become a todo. */
	owes(entry: StateEntry): boolean { return this.due().some((x) => x.step === "then" && x.lives.some((l) => l.file.states.includes(entry))); }
	/** What is still due of a car's life, in words (trainsettled.ts). */
	open(file: CarFile): string[] {
		const same = (f: CarFile) => f.app === file.app && f.car.head === file.car.head && f.states[0]?.at === file.states[0]?.at;
		return this.due().filter((x) => x.lives.some((l) => same(l.file))).map((x) => (x.step === "then" ? "its steps after the landing are no todo yet" : `its todo has not moved (${x.step})`));
	}
	/** How a state is told to a session that moves its own todos (the table of docs/specs/2026-12-23-car-settle.md). */
	voice(file: CarFile, entry: StateEntry): Voice {
		const step: Step = entry.state === "landed" && file.then?.length ? "then" : entry.state;
		const life = this.d.book.todoRead().lives.find((l) => l.file.states.includes(entry)), record: CarTodo = life ? recordOf(life) : { done: {} }, uid = life && uidOf(life);
		if (entry.state === "landed" && step !== "then" && uid) return { quiet: true };
		if (this.d.now() - Math.max(time(entry.at), this.since) < HOLD_MS && this.due().some((x) => x.step === step && x.lives.some((l) => l.file.states.includes(entry)))) return { wait: true };
		const id = record.done[step]?.id, todo = id === undefined ? undefined : `todo #${id}`;
		switch (entry.state) {
			case "received": return { note: true, next: todo ? `${cap(todo)} is handed over with it; a return opens it again. If nothing else is left, call boss_wrap.` : uid && uid !== "none" ? "Its todo is handed over once the todo's other cars are received." : "No todo went with it: complete the one this car finishes, if it has no other step." };
			case "returned": case "dropped": return { note: false, next: `Rework the car, then send a new car slip.${todo ? ` ${cap(todo)} is open again.` : ""}` };
			case "landed":
				if (step === "then") return { note: false, next: todo ? `What you still do is ${todo}.` : `You still do: ${file.then!.join("; ")}` };
				return { note: true, next: "Complete a todo of yours that this lands, if one is still open." };
		}
	}
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
