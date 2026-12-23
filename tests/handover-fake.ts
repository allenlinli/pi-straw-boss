import { linksIn, ridingLinks, sameLink } from "../src/todo/handed.ts";
import type { Task } from "./ledger-fake.ts";

// The four hand-over writes of pi-todo-ledger (CONTRACT.md, "Hand a todo over") as the fake ledger makes them. tests/ledger-contract.test.ts holds this to the real code wherever that is found, refusals included: a fake that takes what the
// real one refuses hides the faults these writes are tested for.

type Json = Record<string, unknown>;
type Row = { id: number; uid?: string };
export interface List { tasks: Task[]; nextId: number }
export const HANDOVER = ["todo:hand-over", "todo:reopen", "todo:follow-up", "todo:settle"] as const;

const isOpen = (t: Task) => t.status === "pending" || t.status === "in_progress";
const row = (t: Task): Row => ({ id: t.id, ...(t.uid !== undefined ? { uid: t.uid } : {}) });
const refuse = (code: string, more: Json = {}) => ({ reply: { ok: false, code, refusal: code, ...more } });
const knows = (log: readonly { link: string; at: string }[] | undefined, link: string, at: string) => Boolean(log?.some((e) => at <= e.at && sameLink(e.link, link)));
const free = (t: Task, all: readonly Task[]) => isOpen(t) && t.metadata?.waitsOn === undefined && t.metadata?.until === undefined && !t.blockedBy?.some((id) => all.some((b) => b.id === id && (isOpen(b) || ridingLinks(b).length > 0)));
const released = (before: readonly Task[], after: readonly Task[]) => after.filter((t, i) => free(t, after) && !free(before[i]!, before)).map(row);
/** Without the keys that hold nothing. */
const tidy = (t: Task): Task => { if (!t.settled?.length) delete t.settled; if (!Object.keys(t.metadata ?? {}).length) delete t.metadata; return t; };
/** Neither handed over nor waiting: a receipt and a return both end what was there. */
const bare = ({ handedOver: _h, metadata, ...t }: Task): Task => { const { waitsOn: _w, until: _u, ...rest } = metadata ?? {}; return tidy({ ...t, metadata: rest }); };

export function handover(list: List, event: string, req: Json, uid: string): { reply: Json; next?: List } {
	const text = (k: string) => (typeof req[k] === "string" ? (req[k] as string).trim() : ""), at = text("at"), line = text("line"), links = linksIn(req.to ?? req.link), link = links[0]!;
	const needs = { "todo:hand-over": ["item", "to", "receipt", "line", "at"], "todo:reopen": ["item", "link", "reason", "at"], "todo:follow-up": ["link", "subject"], "todo:settle": ["link", "line", "at"] }[event]!;
	if (needs.some((k) => !text(k)) || !links.length || (event !== "todo:follow-up" && req.link !== undefined && links.length > 1)) return refuse("invalid");
	const put = (task: Task): List => ({ ...list, tasks: list.tasks.map((t) => (t.id === task.id ? task : t)) }), said = (t: Task, changed: boolean) => ({ ok: true, changed, ...row(t), status: t.status });
	if (event === "todo:follow-up") {
		const made = list.tasks.find((t) => { const of = linksIn(t.source); return of.length === links.length && of.every((l) => links.some((x) => sameLink(x, l))); });
		if (made) return { reply: said(made, false) };
		const task: Task = { id: list.nextId, uid, subject: text("subject"), status: "pending", description: (req.lines as string[]).map((l) => `- ${l.replace(/\s+/g, " ").trim()}`).join("\n"), source: links.join(" ") };
		return { reply: said(task, true), next: { tasks: [...list.tasks, task], nextId: list.nextId + 1 } };
	}
	const task = req.item === undefined ? undefined : list.tasks.find((t) => t.uid === req.item);
	if (task?.moved) return refuse("moved", { movedTo: task.moved.to });
	if (req.item !== undefined && (!task || task.status === "deleted")) return refuse("unknown");
	if (event === "todo:settle") {
		const cleared: Json[] = [], tasks = list.tasks.map((t): Task => {
			const waits = isOpen(t) && linksIn(t.metadata?.waitsOn).some((l) => sameLink(l, link)), to = t.status === "completed" ? linksIn(t.handedOver?.to) : [];
			if (!(waits || to.some((l) => sameLink(l, link)) || (t === task && (isOpen(t) || to.length))) || knows(t.returned, link, at)) return t;
			const next: Task = knows(t.settled, link, at) ? { ...t } : { ...t, settled: [...(t.settled ?? []).filter((e) => at < e.at || !sameLink(e.link, link)), { link, line, at }] };
			if (!waits) return knows(t.settled, link, at) ? t : next;
			const left = linksIn(t.metadata!.waitsOn).filter((l) => !sameLink(l, link)).join(" "), { waitsOn: _w, ...rest } = t.metadata!;
			cleared.push({ ...row(t), ...(left ? { waitsOn: left } : {}), ...(typeof rest.until === "string" ? { until: rest.until } : {}) });
			return tidy({ ...next, metadata: { ...rest, ...(left ? { waitsOn: left } : {}) } });
		});
		if (tasks.every((t, i) => t === list.tasks[i])) return { reply: { ok: true, changed: false, cleared: [], released: [] } };
		return { reply: { ok: true, changed: true, cleared, released: released(list.tasks, tasks) }, next: { ...list, tasks } };
	}
	const over = task!.status === "completed" ? task!.handedOver : undefined;
	if (!over && !isOpen(task!)) return refuse("closed");
	if (event === "todo:reopen") {
		if (knows(task!.returned, link, at)) return { reply: said(task!, false) };
		const noted = tidy({ ...task!, settled: (task!.settled ?? []).filter((e) => at < e.at || !sameLink(e.link, link)), returned: [...(task!.returned ?? []), { link, reason: text("reason"), at }] });
		const back: Task = over && at < over.at ? noted : { ...bare(noted), status: "in_progress" };
		return { reply: said(back, true), next: put(back) };
	}
	if (over && at <= over.at) { const to = linksIn(over.to); return to.length === links.length && to.every((l) => links.some((x) => sameLink(x, l))) ? { reply: { ...said(task!, false), unsettled: ridingLinks(task), released: [] } } : refuse("stale"); }
	if (task!.returned?.some((r) => at <= r.at)) return refuse("stale");
	const sent: Task = { ...bare(task!), status: "completed", handedOver: { to: links.join(" "), receipt: text("receipt"), line, at } }, next = put(sent);
	return { reply: { ...said(sent, true), unsettled: ridingLinks(sent), released: released(list.tasks, next.tasks) }, next };
}
