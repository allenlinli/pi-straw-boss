import type { ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { localeOf } from "../locale.ts";
import type { Kit } from "../state.ts";
import { rec } from "./facts.ts";

// This pane only. Keep no message, summary, tool input/output, provider headers or error text.
type Warn = (en: string, zh: string) => void;
const LARGE = 32_768;
const POLLS = new Set(["MonitorList", "LoopList", "board_read"]);
const RATE = /(?:^|\bhttp\s+|\bstatus[: ]+|\bcode[: ]+)429\b|too many requests|rate[ _-]?limit/i;

/** Five observations inside a sliding window. A change or a full window of quiet rearms the notice. */
function streak(span: number) {
	let times: number[] = [], warned = false, last: number | undefined;
	return (at?: number) => {
		if (at === undefined || last === undefined || at < last || at - last > span) { times = []; warned = false; }
		last = at;
		if (at === undefined || warned) return false;
		times = times.filter(t => at - t <= span);
		times.push(at);
		warned = times.length === 5;
		return warned;
	};
}

function checks(now: () => number, warn: Warn) {
	const polls = streak(60_000), loops = streak(300_000), pending = new Set<string>();
	let last: string | undefined, handling: string | undefined;
	const changed = () => { polls(); loops(); handling = last = undefined; };
	return { changed,
		fire(d: unknown) {
			if (!rec(d) || typeof d.loopId !== "string" || !/^\d{1,16}$/.test(d.loopId)) return;
			if (d.recurring !== true || d.monitorOutcome) return void pending.delete(d.loopId);
			pending.add(d.loopId);
			if (pending.size > 128) pending.delete(pending.values().next().value!);
		},
		message(m: unknown) {
			if (!rec(m)) return;
			if (m.role === "user") return changed();
			if (m.role !== "custom" || m.customType !== "pi-loop-monitor" || !rec(m.details)) return;
			const ids = Array.isArray(m.details.loopIds) ? m.details.loopIds : [m.details.loopId];
			// A combined notification can include a completion. Attribute only an unambiguous, delivered wake.
			if (ids.length === 1 && pending.has(ids[0])) handling = ids[0]; else changed();
			for (const id of ids) pending.delete(id);
		},
		turn(reason: string, results: TurnEndEvent["toolResults"]) {
			if (reason === "toolUse" && results?.length && results.every(r => !r.isError && POLLS.has(r.toolName))) {
				if (!handling && polls(now())) warn("5 status checks in a minute without a todo or monitor change. Wait for a monitor completion instead.", "一分鐘內查了 5 次狀態，待辦和監控都沒變。請改等監控完成通知。");
			} else if (!(handling && reason === "stop" && !results?.length)) changed();
		},
		settled() {
			if (!handling) return;
			if (last !== handling) loops();
			last = handling;
			handling = undefined;
			if (loops(now())) warn(`Loop #${last}: 5 wakes in 5 minutes without a todo or monitor change. Check the interval or wait for an event.`, `迴圈 #${last} 在 5 分鐘內喚醒了 5 次，待辦和監控都沒變。請檢查間隔，或改等事件通知。`);
		},
	};
}

function progress(now: () => number, warn: Warn) {
	const work = checks(now, warn);
	let turnId: string | undefined, failed = 0, rates = 0, saw429 = false, compacted = false;
	let compactId: string | undefined, boundary: string | undefined, failures = 0, large = false, stalled = false;
	const rate = () => {
		if (++rates === 2) warn("Repeated provider rate limits. Check the retry window before requesting more work.", "服務商連續限流。請先確認何時能重試，再要求更多工作。");
	};
	return { ...work,
		start() { saw429 = false; },
		response(status: number) { if (status === 429) { saw429 = true; rate(); } },
		end({ message, messageEntryId, toolResults }: TurnEndEvent) {
			if (message?.role !== "assistant" || (messageEntryId && turnId === messageEntryId)) return;
			turnId = messageEntryId;
			const reason = message.stopReason;
			work.turn(reason, toolResults);
			const limited = reason === "error" && (saw429 || RATE.test(message.errorMessage ?? ""));
			if (!limited) rates = 0;
			else if (!saw429) rate(); // the final error and its HTTP response are one attempt
			saw429 = false;
			if (!limited && (reason === "error" || reason === "length")) {
				if (++failed === 2) {
					const why = compacted ? "after compaction" : "no new compaction", zh = compacted ? "已壓縮" : "未再壓縮";
					if (reason === "length") warn(`Two incomplete turns, last hit the length limit (${why}). Split the output into smaller parts.`, `連續兩輪未完成，這輪達到長度上限（${zh}）。請分段輸出。`);
					else warn(`Two incomplete turns, last ended in error (${why}). Check the provider error before retrying.`, `連續兩輪未完成，這輪發生錯誤（${zh}）。請先檢查服務商的錯誤再重試。`);
				}
			} else failed = 0;
			compacted = false;
		},
		compact(id: string, first: string, size: number) {
			if (id && id === compactId) return;
			compactId = id;
			compacted = true;
			failures = 0;
			if (size >= LARGE && !large) warn(`Compaction summary: ${size} UTF-16 units. Shorten the handoff before continuing.`, `壓縮摘要長達 ${size} 個 UTF-16 單位。請先縮短交接內容再繼續。`);
			large = size >= LARGE;
			if (first && first === boundary && !stalled) warn("Compaction kept the same boundary twice. Check the retained context before compacting again.", "連續兩次壓縮都從同一筆紀錄開始保留。請先檢查留下的內容，再決定是否壓縮。");
			stalled = !!first && first === boundary;
			boundary = first;
		},
		failure(aborted: boolean) {
			if (aborted) failures = 0;
			else if (++failures === 2) warn("Compaction failed twice. Check the error and shorten the handoff before retrying.", "壓縮連續失敗兩次。請查看錯誤、縮短交接內容後再試。");
		},
	};
}

/** Register after the bridge so a change in the existing todo projection breaks a polling streak before this turn counts. */
export function registerProgress({ pi, cfg, guiDir }: Kit) {
	let current: ReturnType<typeof progress> | undefined;
	const changed = () => current?.changed();
	const offs: (() => void)[] = [];
	const clear = () => { current = undefined; offs.splice(0).forEach(off => off()); };
	const reset = (ctx: ExtensionContext) => {
		clear();
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		current = progress(cfg.now, (en, zh) => ctx.ui.notify(`sb: ${localeOf(cfg.env, guiDir) === "en" ? en : zh}`, "warning"));
		offs.push(pi.events.on("loop:fire", d => current?.fire(d)));
		for (const event of ["monitor:started", "monitor:output", "monitor:finished"]) offs.push(pi.events.on(event, changed));
	};
	pi.on("session_start", (_, c) => reset(c));
	pi.on("session_tree", (_, c) => reset(c));
	pi.on("session_shutdown", clear);
	pi.on("message_start", e => current?.message(e.message));
	pi.on("agent_settled", () => current?.settled());
	// A worker observes only events its bridge already needs. Its turn_end still reports provider errors.
	if (!cfg.env.PI_SUBAGENT_ID) {
		pi.on("turn_start", () => current?.start());
		pi.on("after_provider_response", e => current?.response(e.status));
		pi.on("session_compact_failed", e => current?.failure(e.aborted));
	}
	pi.on("turn_end", e => current?.end(e));
	pi.on("session_compact", ({ compactionEntry: c }) => { if (c) current?.compact(c.id, c.firstKeptEntryId, c.summary?.length ?? 0); });
	return { changed };
}
