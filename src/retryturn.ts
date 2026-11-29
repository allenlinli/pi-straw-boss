import { randomUUID } from "node:crypto";

/** An intent lives only during the invoking tool call. The server challenges its registered
 * main over the broker; the control socket alone cannot confirm any intent. */
export function retryTurns() {
	const pending = new Map<string, () => boolean>();
	return {
		async run<T>(local: () => boolean, send: (turn: string) => Promise<T>): Promise<T> {
			const turn = randomUUID();
			pending.set(turn, local);
			try { return await send(turn); } finally { pending.delete(turn); }
		},
		take(turn: string) {
			const local = pending.get(turn);
			pending.delete(turn);
			return local?.() === true;
		},
	};
}
