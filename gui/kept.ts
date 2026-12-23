// What a card or a dialog holds while the page shows another mode, and while a new build waits to be loaded: the control he was in, and whether something he began would be lost.

/** Remembers the control he was last in within `el`; the call gives it the focus again, and is false when it is gone, off, or not drawn. */
export function placeIn(el: HTMLElement): () => boolean {
	let last: HTMLElement | undefined;
	const at = (e: Event) => void (last = (e.target as HTMLElement).closest<HTMLElement>("button, a, input, textarea") ?? last);
	el.addEventListener("focusin", at);
	el.addEventListener("click", at, true); // Safari does not focus a button it was clicked on; in the capture phase, so a focus the click itself moves comes after it
	return () => Boolean(last && el.contains(last) && take(last));
}
/** Gives a control the focus; false when it is off or a browser does not focus it (not drawn). */
export const take = (el: HTMLElement | undefined): boolean => Boolean(el && !(el as HTMLButtonElement).disabled && (el.focus(), document.activeElement === el));

/** Whether `el` holds an answer begun that a reload would lose: a picked option, or a field he changed (a form's in a log too, inside its shadow root). What is off was answered or is over, and the composer keeps its draft in the tab's storage. */
export function begunIn(el: HTMLElement): () => boolean {
	const fields = new Set<HTMLInputElement>();
	el.addEventListener("input", (e) => void fields.add((e.composedPath?.()[0] ?? e.target) as HTMLInputElement));
	return () => {
		for (const f of fields) if (!f.isConnected) fields.delete(f);
		return [...fields].some((f) => !f.disabled && !f.closest(".composer") && (/^(checkbox|radio)$/.test(f.type) ? f.checked !== f.defaultChecked : f.value.trim() !== "")) || [...el.querySelectorAll<HTMLButtonElement>('.ask-opt[aria-checked="true"]')].some((b) => !b.disabled);
	};
}
