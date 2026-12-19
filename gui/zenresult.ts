import type { ZenDeps } from "./zentypes.ts";

// Keep the panel the boss answered. The rows lose their opacity first; only then do they give up
// their room. Both steps fit inside the model's 1.2 s outcome, before the card itself dissolves.
const FADE_MS = 620, FIT_MS = 460;
const motion = { duration: FIT_MS, easing: "cubic-bezier(0.4, 0, 0.2, 1)" };

// Removing controls can move even the title when the browser clamps a scrolled card. Split only
// branches containing controls: a surviving row and all its words must travel together, once.
function survivors(root: Element): Element[] {
	return Array.from(root.children).flatMap((part) => {
		if (part.hasAttribute("data-dismiss")) return [];
		return part.querySelector("[data-dismiss], [data-picked]") ? survivors(part) : [part];
	});
}

function fit(card: HTMLElement, still: boolean) {
	if (card.dataset.gone !== undefined) return;
	if (still || !card.animate) return void (card.dataset.result = "fit");
	// Measure both layouts in one turn. The stage centres the shrinking frame; translate the words
	// by their displacement *within* it, not the change of screen position. Never scale the text.
	const before = card.getBoundingClientRect();
	const parts = survivors(card);
	const from = parts.map((part) => part.getBoundingClientRect());
	card.dataset.result = "fit";
	const after = card.getBoundingClientRect();
	const to = parts.map((part) => part.getBoundingClientRect());
	if (before.height !== after.height) card.animate({ height: [`${before.height}px`, `${after.height}px`] }, motion);
	parts.forEach((part, i) => {
		const start = from[i]!, end = to[i]!;
		if (!start.height || !end.height) return;
		const x = start.left - before.left - (end.left - after.left), y = start.top - before.top - (end.top - after.top);
		if (x || y) part.animate({ transform: [`translate(${x}px, ${y}px)`, "translate(0, 0)"] }, motion);
	});
}

/** Direct decisions (including Cancel) name their button. Send confirms the panel's checked rows
 * and written answers instead. The button with focus need not be the answer, even on Enter. */
export function showResult(card: HTMLElement, direct: HTMLElement | null | undefined, later: NonNullable<ZenDeps["later"]>, still: () => boolean) {
	card.setAttribute("inert", "");
	for (const el of card.querySelectorAll<HTMLElement>(".zen-answer button:not(.zen-sum), .zen-answer textarea, .ask-memo, .wc-main, .zen-acts button")) {
		const keep = direct ? el === direct : el.getAttribute("aria-checked") === "true" || (el.matches("textarea, .ask-memo") && (el as HTMLTextAreaElement | HTMLInputElement).value.trim() !== "" && !el.closest("[hidden]"));
		el.setAttribute(keep ? "data-picked" : "data-dismiss", "");
	}
	card.dataset.result = "fade";
	if (still()) return fit(card, true);
	// A fast keyboard answer can beat the staggered entrance. Finish it without resetting opacity.
	for (const a of card.getAnimations?.({ subtree: true }) ?? []) if ("animationName" in a && a.animationName === "zen-in" && a.playState === "running") a.updatePlaybackRate(5);
	later(() => fit(card, still()), FADE_MS);
}
