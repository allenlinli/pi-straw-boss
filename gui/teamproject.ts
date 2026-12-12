import { h } from "./dom.ts";
import { folderPicker } from "./picker.ts";
import { m } from "./sentences.ts";

/** Browsing never selects a project. A move or a new prefill invalidates even a previous selection of the same folder. */
export function teamProject() {
	const up = h("button", { type: "button", class: "later" }, m.link_project_up());
	const select = h("button", { type: "button", class: "later" }, m.link_project_select());
	const result = h("div", { class: "link-project", role: "status" });
	const { picker, el } = folderPicker({}, () => {}, choose, m.link_project_browsing());
	let selected: string | undefined, changed = () => {};
	const candidate = () => {
		const { listed, home } = picker.state();
		return listed && listed !== home ? listed : undefined;
	};
	function draw() {
		const { listed, home, crumbs } = picker.state();
		up.disabled = crumbs.length < 2;
		select.disabled = !candidate();
		result.dataset.selected = String(!!selected);
		const hint = listed === home ? m.link_project_home() : m.link_project_help();
		result.replaceChildren(h("span", null, m.link_project_selected()), h("b", null, selected ?? m.link_project_none()), ...(selected ? [] : [hint]));
		changed();
	}
	function choose() {
		selected = candidate();
		draw();
	}
	function reset() { selected = undefined; draw(); }
	picker.on(reset);
	up.onclick = () => {
		const parent = picker.state().crumbs.at(-2);
		if (parent) void picker.go(parent.path);
	};
	select.onclick = choose;
	draw();
	return {
		controls: [el, h("div", { class: "devices-acts link-pick-actions" }, up, select), result],
		get value() { return selected; },
		onChange(run: () => void) { changed = run; },
		prefill(path?: string) { if (path) void picker.go(path); else reset(); },
	};
}
