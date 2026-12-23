// The page's modes as one control (`#mode-switch`, first in the header): Dashboard, the page in the device's theme, and Zen (boss, 2026-12-24: 「就當成一般的模式切換」). A mode is one button of the group with its `data-mode`, so another mode is another
// button and its glyph. It is the same element in every mode: Zen hides the rest of the header around it (style.css), so it stays on the same pixels.
// What is lit is `data-mode` on <html>, which boot.js sets for the first frame; `aria-pressed` says the same to a reader. On the settings page a device in Zen still has Zen lit: the page only sets it aside (viewface.ts).

export type ModeName = "dashboard" | "zen";
export interface ModeDeps {
	root: Pick<HTMLElement, "dataset">;
	/** The Zen mode is on (mode.ts). */
	on(): boolean;
	pick(name: ModeName): void;
}

export function mountModes(group: HTMLElement, d: ModeDeps) {
	const buttons = [...group.querySelectorAll<HTMLButtonElement>("button")];
	const sync = () => {
		const now: ModeName = d.on() ? "zen" : "dashboard";
		d.root.dataset.mode = now;
		for (const b of buttons) b.setAttribute("aria-pressed", String(b.dataset.mode === now));
	};
	// The button lets go of the focus: Enter and Space are keys of the mode it opened (Zen's next card, the next alert), and would press the button again.
	for (const b of buttons) b.addEventListener("click", () => (b.blur(), d.pick(b.dataset.mode as ModeName)));
	sync();
	return { /** The mode may have moved (the palette, a session opened from Zen): light the one that is on. */ sync };
}
