import { AsyncLocalStorage } from "node:async_hooks";

/** A review claim belongs to the invocation, not the pane name. The provider retained over a reload
 * must see the same scope as the newly loaded tool, including in Maestro's asynchronous fallback. */
export interface ReviewStart { current(): Promise<void>; requireControl?(): void; closed?: boolean; dispatched?: boolean }
const KEY = Symbol.for("pi-straw-boss/review-start");
type Scope = AsyncLocalStorage<ReviewStart | undefined>;
const scope = () => (globalThis as Record<symbol, Scope>)[KEY] ??= new AsyncLocalStorage<ReviewStart | undefined>();
// Supervision can wake a new turn inside an old claim. Shadow it for this invocation only;
// asynchronous fallbacks of the original invocation must still see its gate.
export const reviewed = <T>(guard: ReviewStart | undefined, run: () => T) => scope().run(guard, run);

/** Maestro may spend time preparing a request and again acquiring the shell. Revalidate at both boundaries. */
export async function checkReview(dispatch: boolean): Promise<void> {
	const gate = scope().getStore();
	if (!gate) return;
	if (!gate.closed && !gate.dispatched) await gate.current();
	// The tool may have finished, or a competing dispatch won, while validation was in flight.
	if (gate.closed) throw new Error("Review launch closed; no automatic replacement");
	if (gate.dispatched) throw new Error("This review has already dispatched a child; no automatic replacement");
	gate.requireControl?.();
	if (dispatch) gate.dispatched = true;
}
