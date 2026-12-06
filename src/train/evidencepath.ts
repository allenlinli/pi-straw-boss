import { isAbsolute, join, resolve } from "node:path";

export const unreadEvidence = (ticket: string | undefined, path: string) => `sb: car ${ticket}: cannot read the evidence file ${path}`;

/** Receipt and train todo resolve evidence and its referenced files from the session's folder. */
export const evidencePath = (path: string, cwd: string, home: string) => path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : isAbsolute(path) ? path : resolve(cwd, path);
