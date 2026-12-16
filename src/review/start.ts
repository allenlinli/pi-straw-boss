import { AsyncLocalStorage } from "node:async_hooks";

/** A review claim belongs to the invocation, not the pane name. The provider retained over a reload
 * must see the same scope as the newly loaded tool, including in Maestro's asynchronous fallback. */
export interface ReviewStart { current(): Promise<void>; dispatched?: boolean; refused?: boolean }
const KEY = Symbol.for("pi-straw-boss/review-start");
const scope = () => (globalThis as Record<symbol, AsyncLocalStorage<ReviewStart>>)[KEY] ??= new AsyncLocalStorage<ReviewStart>();
export const reviewed = <T>(guard: ReviewStart, run: () => T) => scope().run(guard, run);

/** Maestro may spend time preparing a request and again acquiring the shell. Revalidate at both boundaries. */
export async function checkReview(dispatch: boolean): Promise<void> {
	const gate = scope().getStore();
	if (!gate) return;
	if (gate.dispatched) throw new Error("This review has already dispatched a child; no automatic replacement");
	try { await gate.current(); }
	catch (error) { gate.refused = true; throw error; }
	if (dispatch) gate.dispatched = true;
}
