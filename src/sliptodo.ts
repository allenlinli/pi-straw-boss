import type { CapTask } from "./capacity.ts";
import { namesTicket } from "./carline.ts";
import { type ParsedSlip, withoutSenderKeys, withSlipTodos } from "./train/accept.ts";

// The todo a car carries (docs/specs/2026-12-23-car-settle.md, "The rule"): a sender may name it on the slip as it knows it (`todo: #12`), and sb writes the one in progress when it names none. The slip leaves with the todo's uid,
// since a list number means nothing to the train, and in the sender's own list `clear` gives it to another todo.

export type SlipTodo = Pick<CapTask, "id" | "subject" | "status" | "uid" | "ticket">;
const isOpen = (t: SlipTodo) => t.status === "pending" || t.status === "in_progress";

/** The row a slip's `todo:` names: `#12`, `12`, `<session8>#12` of this session, or a uid. */
function rowOf(word: string, todos: readonly SlipTodo[], me: string): SlipTodo | undefined {
	const m = /^(?:([0-9a-f]{8})?#)?(\d+)$/i.exec(word);
	if (m) return m[1] && m[1].toLowerCase() !== me.slice(0, 8).toLowerCase() ? undefined : todos.find((t) => t.id === Number(m[2]));
	return todos.find((t) => t.uid === word);
}
/** The todo in progress the slip belongs to: the one that names a ticket of the car, else the only one, unless it is about another ticket. */
function inProgress(slip: ParsedSlip, todos: readonly SlipTodo[]): SlipTodo | undefined {
	const doing = todos.filter((t) => t.status === "in_progress" && t.uid), named = doing.filter((t) => (t.ticket !== undefined && slip.tickets.includes(t.ticket)) || namesTicket(t.subject, slip.tickets));
	if (named.length) return named.length === 1 ? named[0] : undefined;
	return doing.length === 1 && doing[0]!.ticket === undefined ? doing[0] : undefined;
}

/** How a session's slips go out. A server that has not shown it takes the sender's own lines (0.186.0, which stays while a train runs, refuses a slip for them) gets none, and what they say stays the sender's to do. */
export const slipsOf = (o: { takes(): Promise<boolean>; todos(): readonly SlipTodo[]; me(): string }) => async (message: string): Promise<{ message: string; note?: string }> => {
	if (await o.takes()) return slipTodos(message, o.todos(), o.me());
	const plain = withoutSenderKeys(message);
	return { message: plain, ...(plain === message ? {} : { note: "It went without its then: and todo: lines, which this computer's sb server does not take yet: keep the todo open, and do those steps yourself after the landing." }) };
};
/** The message with the todo of each of its slips, and what the sender is told of it. */
export function slipTodos(message: string, todos: readonly SlipTodo[], me: string): { message: string; note?: string } {
	const notes: string[] = [];
	const out = withSlipTodos(message, (slip) => {
		const car = slip.tickets[0] ?? slip.fields.branch ?? "?", word = slip.fields.todo?.trim();
		if (word?.toLowerCase() === "none") return "none";
		const row = word ? rowOf(word, todos, me) : inProgress(slip, todos);
		if (row?.uid && isOpen(row)) {
			notes.push(`Car ${car} carries todo #${row.id} "${row.subject.slice(0, 80)}"${word ? "" : " (the one in progress; if that is wrong, send the slip again with todo: #<n> or todo: none)"}.`);
			return row.uid;
		}
		if (word) notes.push(`Car ${car} carries no todo: ${word} is no open todo of this list.`);
		else if (todos.some(isOpen)) notes.push(`Car ${car} carries no todo: sb could not tell which one is its own. To hand one over with it, send the slip again with todo: #<n>.`);
		return undefined;
	});
	return { message: out, ...(notes.length ? { note: notes.join(" ") } : {}) };
}
