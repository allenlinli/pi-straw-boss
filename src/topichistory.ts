import { clean } from "./boardtext.ts";
import type { Topic } from "./topic.ts";

/** Stored with the revision, but not returned as part of the topic (a handover copies the topic, not the old session's history). */
export interface TopicWrite { at: number; workspace?: string; tower: string; line: string }
export interface WriteSource { workspace: string; event?: { id: string; from?: string } }
const day = 24 * 3600_000;
const short = (s: string, max: number) => s.length <= max ? s : `${s.slice(0, max - 1)}…`;
const recent = (at: number, now: number) => Number.isSafeInteger(at) && at <= now && at >= now - day;
const time = (at: number) => new Date(at).toISOString().slice(0, 16) + "Z";

export function historyOf(raw: unknown, t: Topic): TopicWrite[] {
	if (Array.isArray(raw)) return raw.slice(-24).flatMap(r => r && Number.isSafeInteger(r.at) && typeof r.tower === "string" && typeof r.line === "string" && (r.workspace === undefined || typeof r.workspace === "string") ? [{ at: r.at, tower: r.tower, workspace: r.workspace, line: clean(r.line, 400) }] : []);
	// Older sb kept only the last tower stamp and why. Never infer a delta or request id from the current repos (the main might have narrowed them since).
	return t.by === "tower" && t.tower && t.why ? [{ at: t.at, tower: t.tower, line: `${t.session.slice(0, 8)}: last tower record (no diff); why: ${short(t.why, 90)}` }] : [];
}

export function recordWrite(old: TopicWrite[], before: Topic | undefined, next: Topic, source: WriteSource): TopicWrite[] {
	const was = before?.repos ?? [], changes = [
		...next.repos.filter(r => !was.includes(r)).map(r => `+${r}`), ...was.filter(r => !next.repos.includes(r)).map(r => `-${r}`),
		...(before?.name !== next.name ? [`name: ${next.name}`] : []), ...(before?.scope !== next.scope ? [`scope: ${next.scope}`] : []),
	];
	const event = source.event, request = event ? `; event ${short(event.id, 32)}${event.from ? ` from ${short(event.from, 36)}` : ""}` : "";
	const line = `${next.session.slice(0, 8)} r${next.rev ?? 0}: ${short(changes.join(", ") || "confirmed", 120)}${request}; why: ${short(next.why ?? "", 80)}`;
	return [...old.filter(r => recent(r.at, next.at)).slice(-23), { at: next.at, workspace: source.workspace, tower: next.tower!, line }];
}

/** Only the local brief reads these. Old records have no workspace: match the exact writing tower, not the main's current location. */
export const recentLines = (writes: TopicWrite[], workspace: string, tower: string, now: number) => writes.filter(r => recent(r.at, now) && (r.workspace === undefined ? r.tower === tower : r.workspace === workspace)).reverse().sort((a, b) => b.at - a.at).map(r => `${time(r.at)} ${short(clean(r.tower, 128), 45)} → ${r.line}`);
