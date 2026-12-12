import type { Section } from "./router.ts";
import type { mountSettings } from "./settings.ts";

/** Keep only the latest visit while offline or loading. Reconnect retries a failed load, not a visit already shown. */
export function settingsRoute(load: () => Promise<ReturnType<typeof mountSettings>>) {
	let page: ReturnType<typeof mountSettings> | undefined, visit: { section: Section | undefined } | undefined;
	let live = false, loading = false, connection = 0;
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
			show();
		}, () => {
			loading = false;
			if (started !== connection) show(); // a reconnect beat the failed request
		});
	}
	return {
		show(section?: Section) { visit = { section }; show(); },
		hide() { visit = undefined; page?.hide(); },
		live(next: boolean) {
			if (live === next) return;
			live = next;
			if (!live) return;
			connection++;
			page?.resume();
			show();
		},
	};
}
