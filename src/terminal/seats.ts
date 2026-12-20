import type { ServiceKind } from "../coordination/roles.ts";

// These exact tab labels are evidence for seatGate, not just decoration.
export const TOWER_LABEL = "\u{f043b}"; // Nerd Font md-radio_tower
export const HEAD_LABEL = "\u{f01a5}"; // Nerd Font md-crown
export const SEAT_LABEL: Record<ServiceKind, string> = { tower: TOWER_LABEL, head: HEAD_LABEL };
