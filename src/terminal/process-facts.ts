/** A single foreground observation, in the shape consumed by the existing pane gates.
 * Missing facts are not an empty list. Neither a PID filter nor an idle verdict belongs here. */
export interface ProcessFacts {
	shell_pid?: number;
	foreground_process_group_id?: number;
	foreground_processes?: { pid?: number; name?: string; argv0?: string; argv?: string[]; cmdline?: string }[];
}

/** One fresh observation per call. An injected reader owns the same failure contract
 * as the built-in readers (tests/process-reader-contract.ts):
 * - reject (default): a synchronous request throw, rejection or decode error rejects the read.
 * - missing-on-error: all three resolve to undefined.
 * - missing-on-rejection: only a rejected request resolves to undefined. A synchronous
 *   request throw still throws synchronously; a decode failure still rejects the read. */
export type ReadProcesses = (pane: string, failure?: "reject" | "missing-on-rejection" | "missing-on-error") => Promise<ProcessFacts | undefined>;
