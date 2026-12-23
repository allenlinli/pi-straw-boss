import type { Duty } from "../duty.ts";

/** Role marks shared by the `sb_mark` token and the dashboard. */
export const MARK = { main: "\uf005", member: "\uf007", train: "\uf238", integrator: "\uf126" } as const;
/**
 * The mark of each kind (docs/specs/2026-11-09-agent-kinds.md D16), the same drawings as the page's icons. Checked against the glyph names of Nerd Fonts 3.5.1 (glyphnames.json), the version NOTICE.md pins:
 * coordinator md-ship_wheel U+F0833, integrator fa-code_fork U+F126, releaser fa-rocket U+F135, standing md-lighthouse U+F09FF, train fa-train U+F238, worker md-wrench U+F05B7, scout md-binoculars U+F00A5,
 * planner md-pencil_ruler U+F1353, reviewer md-magnify U+F0349. A main with no known kind keeps `MARK.main`, a subagent with none `ARROW`.
 */
export const KIND_MARK = {
	coordinator: "\u{f0833}", integrator: MARK.integrator, releaser: "\uf135", standing: "\u{f09ff}", train: MARK.train,
	worker: "\u{f05b7}", scout: "\u{f00a5}", planner: "\u{f1353}", reviewer: "\u{f0349}",
} as const satisfies Record<Duty | "train", string>;
/** A project lead's mark: its standing kind, then the star. A sidebar rule that starts with the lighthouse still matches it. */
export const LEAD_MARK = `${KIND_MARK.standing} ${MARK.main}`;
export const ARROW = "[sub]";
/** The `sb_mark` prefix of an ally run's pane; the device's label follows it. */
export const ALLY_MARK = "[ally]";
