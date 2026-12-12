import { h } from "./dom.ts";
import { m } from "./sentences.ts";
import type { Section } from "./router.ts";
import type { mountSettings } from "./settings.ts";

export function showLoadFailure(body: HTMLElement, section: string, retry: () => void) {
	const focused = body.contains(document.activeElement), button = h("button", { class: "pair-btn", type: "button" }, m.connect_retry());
	button.onclick = retry;
	body.replaceChildren(h("div", { class: "set-failed", role: "alert" }, m.set_load_failure({ section }), button));
	if (focused) button.focus();
}

/** Keep only the latest visit while offline or loading. Reconnect retries a failed load, not a visit already shown. */
export function settingsRoute(load: () => Promise<ReturnType<typeof mountSettings>>, notice: HTMLElement) {
	let page: ReturnType<typeof mountSettings> | undefined, visit: { section: Section | undefined } | undefined;
	let live = false, loading = false, connection = 0, teams = false;
	const focusTitle = () => notice.closest("section")?.querySelector<HTMLElement>("#settings-title")?.focus({ preventScroll: true });
	function show() {
		if (!visit || !live || loading) return;
		if (page) {
			const { section } = visit;
			visit = undefined;
			return page.show(section);
		}
		const started = connection;
		loading = true;
		void load().then((mounted) => {
			loading = false;
			page = mounted;
			if (notice.contains(document.activeElement)) focusTitle();
			notice.replaceChildren();
			show();
		}, () => {
			loading = false;
			if (started !== connection) show(); // a reconnect beat the failed request
			else if (visit) showLoadFailure(notice, m.settings(), show);
		});
	}
	return {
		show(section?: Section) {
			if (teams !== (section === "teams")) page?.hide();
			teams = section === "teams";
			visit = { section };
			show();
		},
		hide() { visit = undefined; notice.replaceChildren(); page?.hide(); },
		live(next: boolean) {
			if (live === next) return;
			live = next;
			if (!live) return;
			connection++;
			if (visit?.section === "teams") focusTitle(); // the route changed while its heading was inert
			page?.resume();
			show();
		},
	};
}
