export const MAIN_WAIT_MS = 60_000;

/** A limit was hit (a sender's one opened main at a time, an integrator's or a train's count): nothing opened, and the same request may be tried again once an opened main has finished. A folder pi must not start in (SettingsRefused) is refused the same way. */
export class OpenLimitError extends Error {}
