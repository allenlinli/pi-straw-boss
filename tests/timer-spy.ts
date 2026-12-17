import { getCallSites } from "node:util";

// The timers a test world starts, counted while they live (a mutation check of "this timer is never armed" needs more than a log line): `live(ms)` is how many setInterval or setTimeout timers of that delay run now.
export function timerSpy(trace?: { ms: number; source: string }) {
	const real = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
	const live = new Map<unknown, { ms: number; kind: "interval" | "timeout"; matched?: boolean }>();
	globalThis.setInterval = ((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => { const t = real.setInterval(fn, ms, ...rest); live.set(t, { ms: ms ?? 1, kind: "interval" }); return t; }) as never;
	globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
		const t = real.setTimeout((...a: unknown[]) => { live.delete(t); fn(...a); }, ms, ...rest);
		// Classify each arm, including a poll's next tick. Keep neither the stack nor the path.
		const caller = trace && ms === trace.ms ? getCallSites(2, { sourceMap: false })[1]?.scriptName : undefined;
		live.set(t, { ms: ms ?? 1, kind: "timeout", matched: caller ? caller === trace?.source : undefined });
		return t;
	}) as never;
	globalThis.clearInterval = ((t: never) => (live.delete(t), real.clearInterval(t))) as never;
	globalThis.clearTimeout = ((t: never) => (live.delete(t), real.clearTimeout(t))) as never;
	return {
		live: (ms: number, kind: "interval" | "timeout") => [...live.values()].filter((x) => x.ms === ms && x.kind === kind).length,
		traced() {
			const timers = [...live.values()].filter((x) => x.kind === "timeout" && x.ms === trace?.ms);
			const matched = timers.filter((x) => x.matched).length, other = timers.filter((x) => x.matched === false).length;
			return { matched, other, unknown: timers.length - matched - other };
		},
		restore() { Object.assign(globalThis, real); },
	};
}
