import { type ConversationStatus, type Active, type Svc } from "./runtypes.ts";
import { iso } from "./phrase.ts";
import { type BossPointer, type ConversationInfo, readPointer, resumable, sessionsRoot, underRoot, writePointer } from "./bossconv.ts";
import { type RunRecord, writeRun } from "./towerrunstore.ts";
import { appendChapter, headResume, recapOf } from "./headchapters.ts";
import { type RunCore, PROMPT_WAKE_MS, onDisk } from "./runcore.ts";

export function createRunConv(c: RunCore) {
	const { now, slot, win, headRun, error, t } = c;
	/** The boss wrote at the tower prompt (or the GUI) a short while ago and no run was live: the run these events wake is their conversation. */
	const bossWake = (svc: Svc) => svc.bossAt !== undefined && now() - svc.bossAt <= PROMPT_WAKE_MS;
	/** Whether the boss's last session may be resumed, and the record of how the conversation begins. */
	const conversationOf = async (svc: Svc): Promise<{ info: ConversationInfo; file?: string }> => {
		const ws = svc.ref.workspace, pointer = readPointer(slot, ws);
		const live = await svc.ref.liveSessions?.().catch(() => [] as string[]) ?? [];
		const got = resumable(pointer, { now: now(), root: c.o.sessions ?? sessionsRoot(), live, ...(win || process.getuid === undefined ? {} : { uid: process.getuid() }) });
		const base = pointer ? { from: pointer.startedAt, after: pointer.lastAt } : {};
		return got.ok ? { file: got.file, info: { resumed: true, ...base, turns: pointer!.turns } } : { info: { resumed: false, ...(pointer ? { after: pointer.lastAt } : {}), turns: 0, why: got.why } };
	};
	/**
	 * The head tower's conversation for a run: always the pointer's session unless `headResume` says a chapter begins (over 8 MB, the boss's `/new`, a file that fails the checks). The record gets the chapter (and, when it starts one,
	 * the recap of the last lines); `info` is the boss-conversation record, kept only for a run the boss's word woke.
	 */
	const headConversationOf = async (svc: Svc, boss: boolean, rec: RunRecord): Promise<{ info?: ConversationInfo; file?: string }> => {
		const ws = svc.ref.workspace, pointer = readPointer(slot, ws);
		const live = await svc.ref.liveSessions?.().catch(() => [] as string[]) ?? [];
		const got = headResume(slot, pointer, { now: now(), root: c.o.sessions ?? sessionsRoot(), live, ...(win || process.getuid === undefined ? {} : { uid: process.getuid() }) });
		const base = pointer ? { from: pointer.startedAt, after: pointer.lastAt } : {};
		rec.chapter = got.resumed ? { n: got.n, since: pointer!.startedAt, turns: pointer!.turns, resumed: true } : { n: got.n, since: iso(now()), turns: 0, resumed: false, why: got.why, ...(pointer ? { recap: await recapOf(pointer.file) } : {}) };
		const info: ConversationInfo = got.resumed ? { resumed: true, ...base, turns: pointer!.turns } : { resumed: false, ...(pointer ? { after: pointer.lastAt } : {}), turns: 0, why: got.why };
		return { ...(boss ? { info } : {}), ...(got.resumed ? { file: got.file } : {}) };
	};
	/** The boss wrote in a conversation: its turn count and the pointer's `lastAt` move (the pointer is the run's own once its file is reported). */
	function bossTurn(a: Active) {
		if (!a.rec.conversation && !headRun(a)) return;
		settlePointer(a);
		a.turns = (a.turns ?? 0) + 1;
		try {
			if (a.pendingFile !== undefined) (a.rec.turns = a.turns, writeRun(slot, a.rec));
			const was = readPointer(slot, a.rec.workspace);
			if (was?.run === a.rec.id) writePointer(slot, a.rec.workspace, { ...was, lastAt: iso(now()), turns: a.turns });
		} catch (cause) { error("conversation", (cause as Error).message); }
	}
	/** The conversation's session file is known: it becomes the boss session (only a conversation moves the pointer, and only a file under pi's sessions folder). */
	function keepPointer(a: Active, file: string) {
		const path = underRoot(file, c.o.sessions ?? sessionsRoot());
		if (!path) return error("conversation", `${a.rec.id}: the session file is not under pi's sessions folder, so it is not kept as the boss session`);
		const was = readPointer(slot, a.rec.workspace), same = was?.file === path;
		const next: BossPointer = { file: path, run: a.rec.id, startedAt: same ? was!.startedAt : iso(now()), lastAt: iso(now()), turns: same ? Math.max(a.turns ?? 0, was!.turns) : a.rec.conversation?.resumed || a.rec.chapter?.resumed ? 0 : a.turns ?? 0, ...(a.fresh ? { fresh: true as const } : {}) };
		a.turns = next.turns;
		// The head's conversation lists each session file once as a chapter (the history reads them all).
		if (headRun(a) && !same) try { appendChapter(slot, now(), path, a.rec.chapter?.why ?? "the first conversation"); } catch (cause) { error("conversation", (cause as Error).message); }
		try { writePointer(slot, a.rec.workspace, next); } catch (cause) { error("conversation", (cause as Error).message); }
	}
	/** A reported session file that was not on disk yet is kept as the boss session once it is (every check of `keepPointer` then applies); a file that never appears is no pointer and no error. */
	function settlePointer(a: Active) {
		const file = a.pendingFile;
		if (file === undefined || !onDisk(file)) return;
		a.pendingFile = undefined;
		a.rec.deferred = undefined;
		try { writeRun(slot, a.rec); } catch (cause) { error("conversation", (cause as Error).message); }
		keepPointer(a, file);
	}
	/** The boss asked for a new session while this conversation's file was not the pointer's: the run holds the mark until its file is kept (a restart keeps it). */
	function holdFresh(a: Active) {
		a.fresh = true;
		a.rec.fresh = true;
		try { writeRun(slot, a.rec); } catch (cause) { error("conversation", (cause as Error).message); }
	}
	/** The boss asked for a new session: the pointer says so, so the next conversation does not resume. */
	function markFresh(workspace: string) {
		const was = readPointer(slot, workspace);
		if (was) writePointer(slot, workspace, { ...was, fresh: true });
	}
	/** The boss is in an event run (not a conversation): the record says when, so the next conversation's brief can name the run and what it left. */
	function markBossIn(a: Active) {
		if (a.rec.conversation || a.rec.bossIn) return;
		a.rec.bossIn = iso(now());
		writeRun(slot, a.rec);
	}
	const conversationStatus = (a: Active): ConversationStatus => {
		const c = a.rec.conversation!, idle = a.idleSince !== undefined;
		return {
			since: a.rec.startedAt, resumed: c.resumed, ...(c.why ? { why: c.why } : {}), turns: a.turns ?? c.turns, idle,
			...(idle && a.boss !== undefined ? { idleAt: Math.max(a.boss, a.idleSince!) + t.bossAway } : {}),
			idleMs: t.bossAway, capAt: (a.bossSince ?? a.started + (a.slept ?? 0)) + t.bossMax,
			...(a.closing !== undefined || a.terminating !== undefined ? { closing: true as const } : {}),
		};
	};
	return { headConversationOf, bossWake, conversationOf, settlePointer, markBossIn, bossTurn, markFresh, holdFresh, conversationStatus, keepPointer };
}
