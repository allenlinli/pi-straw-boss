import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { clean } from "../board.ts";
import { fieldsOf } from "../header.ts";
import type { Slot } from "./record.ts";
import { readQueue } from "./towerstore.ts";
import type { Pane, Session } from "../herdr.ts";
import { nameOf, netMembers } from "../reach.ts";
import { entryName, holdsTopic, readTopics, type Topic, topicCovers, topicLine, topicsDir } from "../topic.ts";

// A `route` call at the tower's intake (docs/specs/2026-11-30-topic-mains.md, The route): before the call wakes a run, sb names the live mains whose topic covers the route's repository, or says none does, so the run
// hands the work on with tower_reply, widens a topic with tower_topic, or opens a main with boss_open_main and a topic. The run decides; this only reads the topics and the net. Kept out of towers.ts and towergate.ts.

const expand = (p: string) => (p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p);
/** Whether a topic covers a route, one way only: a path by repository and folder, a name when an entry's name is the route's or a folder above it (an app topic never covers its whole repository). */
export function routeCovered(topic: Pick<Topic, "repos">, route: string): boolean {
	const path = expand(route.trim());
	if (isAbsolute(path)) return topicCovers(topic, path);
	const want = route.trim().toLowerCase();
	return topic.repos.some((e) => ((n) => n === want || want.startsWith(`${n}/`))(entryName(e).toLowerCase()));
}

/** A pending event for a route this run is handling. Offered is not taken; parked, stale and other runs' events do not count. Identify the route by its original header, including calls queued by older servers. */
export function pendingRouteEvent(slot: Slot, workspace: string, run: string, sender: string): boolean {
	const events = readQueue(slot, workspace).filter(e => e.kind === "intercom" && e.from?.id === sender && !e.drop && (!e.taken || e.taken.run === run));
	return events.some(e => !e.taken) && events.some(e => {
		const header = fieldsOf(e.text);
		return header?.kind === "call_tower" && header.why === "route";
	});
}

export interface RouteInput { stateDir: string; net: { sessions: Session[]; ps: Pane[] }; workspace: string; from: { id: string; name?: string }; route: string }

/** The sb notice of a route call: who covers it here and elsewhere on this computer, or what to open. */
export function routeNotice(i: RouteInput): string {
	const topics = readTopics(topicsDir(i.stateDir)), mains = netMembers(i.net.sessions, i.net.ps).filter(holdsTopic);
	const who = `${clean(i.from.name ?? i.from.id, 40)} (${i.from.id.slice(0, 8)})`, route = clean(i.route, 200);
	const own = topics.get(i.from.id), line = (m: (typeof mains)[number]) => `${clean(nameOf(m.s), 40)} (session ${m.s.id}), topic ${topicLine(topics.get(m.s.id)!)}`;
	const covering = mains.filter((m) => m.s.id !== i.from.id && topics.has(m.s.id) && routeCovered(topics.get(m.s.id)!, i.route));
	const here = covering.filter((m) => m.workspace.id === i.workspace), elsewhere = covering.filter((m) => m.workspace.id !== i.workspace);
	const head = `sb route: ${who} hands off work in ${route}${own ? `, outside its topic ${topicLine(own)}` : ""}.`;
	if (own && routeCovered(own, i.route)) return `${head} Its own topic already covers ${route}: answer it with tower_reply that it may do the work itself.`;
	const parts = [head];
	if (here.length) parts.push(`Mains of this workspace whose topic covers it: ${here.map(line).join("; ")}. Hand the work to one with tower_reply (to: its session id; the request verbatim, with the boss's words), and tell ${who} where it went.`);
	if (elsewhere.length) parts.push(`${here.length ? "Also" : "Mains"} of other workspaces: ${elsewhere.map((m) => `${line(m)} in ${clean(m.workspace.label, 40)}`).join("; ")}; reach one through its tower with tower_send.`);
	if (!covering.length) parts.push(`No live main's topic covers it: open one with boss_open_main (the request verbatim, sender ${i.from.id}, topic {name, scope, repos: ["${route}"]}). Widen ${who}'s own topic with tower_topic instead only when it asks for that and the work belongs with it.`);
	return parts.join(" ");
}
