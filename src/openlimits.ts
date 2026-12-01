export const MAIN_WAIT_MS = 60_000;

/** At most this many mains opened by towers are alive in one workspace, and at most one per sender. */
export const MAX_OPENED_MAINS = 2;

/** A limit was hit: nothing opened, and the same request may be tried again once an opened main has finished. A folder pi must not start in (SettingsRefused) is refused the same way. */
export class OpenLimitError extends Error {}
