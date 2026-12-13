import { h } from "./dom.ts";
import { m } from "./sentences.ts";

// A native disclosure keeps the full timestamp available to keyboard and touch users.
const painters = new WeakMap<HTMLElement, (now: number) => void>();
export function poolStamp(at: number, now: number, kind: "limit" | "due" | "claimed-due") {
	const date = new Date(at), time = h("time", { datetime: date.toISOString() });
	const full = h("span", { class: "board-pool-full" });
	const stamp = h("details", { class: "board-pool-stamp", "data-stamp": kind === "limit" ? "limit" : "due" }, h("summary", null, time), full);
	const paint = (today: number) => {
		const showDate = date.toDateString() !== new Date(today).toDateString();
		const short = date.toLocaleString(undefined, { ...(showDate && { year: "numeric", month: "numeric", day: "numeric" }), hour: "numeric", minute: "2-digit" });
		if (kind === "limit") time.textContent = m.board_pool_until({ time: short });
		else time.replaceChildren(h("span", { class: "board-pool-due" }, m.board_pool_standing(), m.board_cap_sep(), m.board_pool_due({ time: short })),
			...(kind === "claimed-due" ? [h("span", { class: "board-pool-due-phone" }, m.board_pool_due_phone({ time: short }))] : []));
		full.textContent = date.toLocaleString(undefined, { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
			...(at % 1000 && { fractionalSecondDigits: 3 }), timeZoneName: "shortOffset" });
	};
	painters.set(stamp, paint);
	paint(now);
	return stamp;
}

export function poolClock(list: HTMLElement) {
	const desktop = h("span", { class: "board-pool-clock" }), phone = h("span", { class: "board-pool-clock-phone" });
	let day: string | undefined;
	function update(now: number) {
		const date = new Date(now), today = date.toDateString();
		const options = { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" } as const;
		desktop.textContent = m.board_pool_clock({ time: date.toLocaleString(undefined, { ...options, timeZoneName: "short" }) });
		phone.textContent = date.toLocaleString(undefined, options);
		if (day !== today) {
			day = today;
			for (const stamp of list.querySelectorAll<HTMLElement>(".board-pool-stamp")) painters.get(stamp)?.(now);
		}
	}
	return { desktop, phone, update };
}
