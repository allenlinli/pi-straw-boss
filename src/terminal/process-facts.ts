/** A single foreground observation, in the shape consumed by the existing pane gates.
 * Missing facts are not an empty list. Neither a PID filter nor an idle verdict belongs here. */
export interface ProcessFacts {
	shell_pid?: number;
	foreground_process_group_id?: number;
	foreground_processes?: { pid?: number; name?: string; argv0?: string; cmdline?: string }[];
}

/** A failed request and an unreadable answer are different failures. By default both reject. */
export type ReadProcesses = (pane: string, failure?: "reject" | "missing-on-rejection" | "missing-on-error") => Promise<ProcessFacts | undefined>;
