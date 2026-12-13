import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { asBoss } from "../autoscope.ts";
import { ENTRY, type Kit } from "../state.ts";
import type { Probe } from "../stillruns.ts";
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
	refusal(text: string): string | undefined;
	finish(text: string, auto: boolean, unattended: boolean, notes: string, verify?: () => void): Promise<ReturnType<typeof reply>>;
}

/** One approval path for ordinary and backlog wraps. The detailed preview stays in this pane;
 * only the receipt (never the private wait or next step) travels with the milestone. */
export function wrapFlow(kit: Kit, d: Steps) {
	const { pi, cfg, guiDir, me, s } = kit;
	let askingPool: Promise<void> | undefined;
	return async (c: ExtensionContext, summary: string, backlog?: string, signal?: AbortSignal) => {
		const text = summary.replace(/\s+/g, " ").trim(), refused = d.refusal(text);
		if (refused) throw new Error(refused);
		const cwd = c.cwd ?? cfg.cwd(), session = c.sessionManager?.getSessionId() ?? me();
		const preview = backlog === "preview", pausing = backlog !== undefined;
		const running = async () => {
			const active = await d.probe.wrap();
			return [...(c.hasPendingMessages() ? ["messages wait in your queue: read them first"] : []), ...active];
		};
		const notReady = async () => [...(pausing ? [] : await openAtWrap(kit, session, cwd)), ...await running()];
		const check = () => {
			signal?.throwIfAborted();
			const why = d.refusal(text);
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
			return reply(["Preview only. Nothing moved or closed.", view?.preview, timed, pool, next].filter(Boolean).join("\n").slice(0, 48_000), { wrapped: false, blockers: why, ...(token && { backlog: token }) });
		}
		const cleanup = await cleanupReport(pi.events, session); // listed, never run
		const first = pausing ? await plan() : undefined;
		if (first) why.push(...first.blockers);
		if (why.length) throw new Error(`Not ready to wrap up: ${why.join("; ")}.${cleanup ? `\n${cleanup}` : ""}`);
		const pending = () => {
			const held = d.flushMoves(cwd), { pool, timed } = poolRead();
			return { pool, report: [text, held, timed].filter(Boolean).join("\n"), notes: [held, timed, cleanup].filter(Boolean).join("\n") };
		};
		const initial = pending(), { pool, report } = initial, title = `Wrap up ${d.name()}?`, question = `${report}\n\n${pool}`;
		const approved = async (auto: boolean, unattended: boolean, asked: boolean) => {
			if (!asked && !first) return d.finish(report, auto, unattended, initial.notes);
			const current = first ? await plan() : undefined;
			const since = await notReady(), latest = pending();
			if (latest.pool && latest.pool !== pool) since.push("unclaimed pool work or its worktrees changed");
			if (current) since.push(...current.blockers);
			if (since.length) return reply(`${auto ? "Auto mode approved" : "The boss said yes"}, but while he was asked: ${since.join("; ")}. Nothing closed and nothing was sent: handle them, then call boss_wrap again.`, { wrapped: false });
			if (!current) return d.finish(latest.report, auto, unattended, latest.notes);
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
			return d.finish(`${latest.report}\n${saved}`, auto, unattended, [saved, latest.notes].filter(Boolean).join("\n"), verify);
		};
		if (!pool && s.autoOn()) return approved(true, false, false);
		if (!pool && d.attended?.() === false) return approved(true, true, false);
		if (!c.hasUI) {
			if (!pool) throw new Error("This session has no terminal to ask the boss in");
			d.hold();
			if (s.saved.poolWrapAsked !== me()) await (askingPool ??= d.reach.callTower(`For the boss: ${title}\n${question}`, undefined, true, "blocked").then(() => { pi.appendEntry(ENTRY, { poolWrapAsked: (s.saved.poolWrapAsked = me()) }); }).finally(() => { askingPool = undefined; }));
			return reply("The tower has your wrap question. The boss's answer arrives as a message. Claim, drop or reassign the posts as directed, then call boss_wrap again. Nothing closed.", { wrapped: false });
		}
		const confirm = [report, first?.preview, pool && `\n${pool}`].filter(Boolean).join("\n");
		const yes = pool ? await asBoss(() => c.ui.confirm(title, confirm)) : await c.ui.confirm(title, confirm), auto = !pool && s.autoOn();
		if (!yes && !auto) return (d.hold(), reply("The boss said not now: nothing closed. Keep this session open and do nothing more about wrapping up; sb does not ask again until you have worked again.", { wrapped: false }));
		return approved(auto, false, true);
	};
}
