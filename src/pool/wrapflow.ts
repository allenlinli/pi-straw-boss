import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { asBoss } from "../autoscope.ts";
import { ENTRY, type Kit } from "../state.ts";
import type { Probe } from "../stillruns.ts";
import { type CarCheck, carsAtWrap, type Delivery, deliveryLine, deliveryOf, deliveryTitle } from "../wrapdelivery.ts";
import type { WrapDeps } from "../wrapup.ts";
import { cleanupReport } from "../wrapledger.ts";
import { backlogPlan } from "./backlog.ts";
import { poolAtWrap } from "./wrap.ts";
import { openAtWrap } from "./wraptodos.ts";

const reply = (text: string, details: unknown) => ({ content: [{ type: "text" as const, text }], details });
interface Steps extends Pick<WrapDeps, "flushMoves" | "attended" | "reach"> {
	probe: Probe;
	name(): string;
	hold(): void;
	refusal(text: string, delivery: unknown): string | undefined;
	finish(text: string, delivery: Delivery, auto: boolean, unattended: boolean, notes: string, verify?: () => void): Promise<ReturnType<typeof reply>>;
}

/** What the boss's answer to a wrap question sent through the tower is for (WD-D4, Behavior 4): his posts, a pending delivery, or both. */
function towerAsked(pool: boolean, d: Delivery | undefined): string {
	const about = [pool && "your unclaimed pool posts", d && `a delivery that is pending (owner ${d.owner}; tracked ${d.tracked})`].filter(Boolean).join(" and ");
	const steps = [pool && "claim, drop or reassign the posts as directed", d && "act on it, and verify the deploy once it is done (this session stays open for that)"].filter(Boolean).join("; ");
	return `The tower has your wrap question: the boss is asked about ${about}. His answer arrives as a message: ${steps}, then call boss_wrap again. Nothing closed.`;
}

/** One approval path for ordinary and backlog wraps. The detailed preview stays in this pane;
 * only the receipt (never the private wait or next step) travels with the milestone. */
export function wrapFlow(kit: Kit, d: Steps) {
	const { pi, cfg, guiDir, me, s } = kit;
	let askingPool: Promise<void> | undefined;
	return async (c: ExtensionContext, summary: string, delivery: unknown, backlog?: string, signal?: AbortSignal) => {
		const text = summary.replace(/\s+/g, " ").trim(), refused = d.refusal(text, delivery);
		if (refused) throw new Error(refused);
		const shape = deliveryOf(delivery).delivery!, cwd = c.cwd ?? cfg.cwd(), session = c.sessionManager?.getSessionId() ?? me();
		const preview = backlog === "preview", pausing = backlog !== undefined;
		const running = async () => {
			const active = await d.probe.wrap();
			return [...(c.hasPendingMessages() ? ["messages wait in your queue: read them first"] : []), ...active];
		};
		// The car checks (WD-D3) are named before the open work, and run again with every check: a car may land while the boss reads the dialog.
		// They read the cars after the other checks' waits (T1 #5), so what an approval decides on is what the cars say now.
		let cars: CarCheck = { refusals: [], tracked: false };
		const notReady = async () => {
			const open = pausing ? [] : await openAtWrap(kit, session, cwd), active = await running();
			return (cars = carsAtWrap(guiDir, me(), shape), [...cars.refusals, ...open, ...active]);
		};
		const check = () => {
			signal?.throwIfAborted();
			const why = d.refusal(text, delivery);
			if (why) throw new Error(why);
			if (c.sessionManager.getSessionId() !== session || (c.cwd ?? cfg.cwd()) !== cwd) throw new Error("stale session or project; preview again");
			if (c.hasPendingMessages()) throw new Error("messages wait in your queue: read them first");
		};
		const poolRead = () => poolAtWrap(guiDir, me(), s.file, s.branch(), cfg.now());
		const why = await notReady();
		const plan = async () => {
			const current = await backlogPlan(kit, session, cwd, summary);
			if (!preview && backlog !== current.token) throw new Error("stale backlog preview; use backlog: 'preview' again");
			return current;
		};
		if (preview) {
			const { pool, timed } = poolRead();
			const view = await plan().catch((e: Error) => { why.push(e.message); });
			if (view) why.push(...view.blockers);
			if (!c.hasUI && (pool || (!s.autoOn() && d.attended?.() !== false))) why.push("no terminal for required approval");
			const token = !why.length && view ? view.token : undefined;
			const next = token ? `To apply, repeat boss_wrap with the same summary and backlog: "${token}". Normal approval applies.` : `Blocked: ${why.join("; ")}`;
			return reply(["Preview only. Nothing moved or closed.", deliveryLine(shape), view?.preview, timed, pool, next].filter(Boolean).join("\n").slice(0, 48_000), { wrapped: false, blockers: why, ...(token && { backlog: token }) });
		}
		const cleanup = await cleanupReport(pi.events, session); // listed, never run
		const first = pausing ? await plan() : undefined;
		if (first) why.push(...first.blockers);
		// RV-F001: the cars once more after the last wait, so the approval below decides on what they say now.
		if (!why.length) why.push(...(cars = carsAtWrap(guiDir, me(), shape)).refusals);
		if (why.length) throw new Error(`Not ready to wrap up: ${why.join("; ")}.${cleanup ? `\n${cleanup}` : ""}`);
		const pending = () => {
			const held = d.flushMoves(cwd), { pool, timed } = poolRead();
			return { pool, report: [text, held, timed].filter(Boolean).join("\n"), notes: [held, timed, cleanup].filter(Boolean).join("\n") };
		};
		// WD-D4: a pending delivery no car of this session follows is the boss's to approve, as unclaimed posts are; a backlog wrap is his own request (WD-D6).
		const initial = pending(), { pool, report } = initial, gated = shape.state === "pending" && !pausing && !cars.tracked, ask = !!pool || gated;
		const lead = [deliveryLine(shape), gated && cars.unread && `(sb could not read every car file: ${cars.unread})`].filter(Boolean).join("\n");
		const title = `Wrap up ${d.name()}? ${deliveryTitle(shape)}`, question = [lead, report, pool && `\n${pool}`].filter(Boolean).join("\n");
		const approved = async (auto: boolean, unattended: boolean, asked: boolean) => {
			if (!asked && !first) return d.finish(report, shape, auto, unattended, initial.notes);
			const current = first ? await plan() : undefined;
			const since = await notReady(), latest = pending();
			if (latest.pool && latest.pool !== pool) since.push("unclaimed pool work or its worktrees changed");
			// RV-F001: an approval that is not the boss's own holds only while a car still follows a pending delivery.
			if (auto && shape.state === "pending" && !pausing && !cars.tracked) since.push(`no car of yours follows the pending delivery any more${cars.unread ? ` (${cars.unread})` : ""}: only the boss approves it`);
			if (current) since.push(...current.blockers);
			if (since.length) return reply(`${auto ? "Auto mode approved" : "The boss said yes"}, but while he was asked: ${since.join("; ")}. Nothing closed and nothing was sent: handle them, then call boss_wrap again.`, { wrapped: false });
			if (!current) return d.finish(latest.report, shape, auto, unattended, latest.notes);
			check();
			if (!asked && !(unattended ? d.attended?.() === false : s.autoOn())) throw new Error("Automatic approval changed. Preview again.");
			const receipt = await current.apply();
			const active = await running();
			if (active.length) throw new Error(`Backlog saved. Nothing closed: ${active.join("; ")}`);
			const verify = () => {
				check();
				const now = poolRead();
				if (now.pool && now.pool !== pool) throw new Error("Unclaimed pool work changed. Nothing closed.");
				return receipt();
			};
			const saved = verify();
			return d.finish(`${latest.report}\n${saved}`, shape, auto, unattended, [saved, latest.notes].filter(Boolean).join("\n"), verify);
		};
		if (!ask && s.autoOn()) return approved(true, false, false);
		if (!ask && d.attended?.() === false) return approved(true, true, false);
		if (!c.hasUI) {
			if (!ask) throw new Error("This session has no terminal to ask the boss in");
			d.hold();
			// `poolWrapAsked` keeps its key and marks any wrap question the tower took for the boss: one per session.
			if (s.saved.poolWrapAsked !== me()) await (askingPool ??= d.reach.callTower(`For the boss: ${title}\n${question}`, undefined, true, "blocked").then(() => { pi.appendEntry(ENTRY, { poolWrapAsked: (s.saved.poolWrapAsked = me()) }); }).finally(() => { askingPool = undefined; }));
			return reply(towerAsked(!!pool, gated ? shape : undefined), { wrapped: false });
		}
		const confirm = [lead, report, first?.preview, pool && `\n${pool}`].filter(Boolean).join("\n");
		const yes = ask ? await asBoss(() => c.ui.confirm(title, confirm)) : await c.ui.confirm(title, confirm), auto = !ask && s.autoOn();
		if (!yes && !auto) return (d.hold(), reply("The boss said not now: nothing closed. Keep this session open and do nothing more about wrapping up; sb does not ask again until you have worked again.", { wrapped: false }));
		return approved(auto, false, true);
	};
}
