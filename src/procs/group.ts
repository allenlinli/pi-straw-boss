import type { ChildProcess } from "node:child_process";
import { execFileSyncExe } from "../exe.mjs";
import { type Signal, sendSignal } from "./kill.ts";

// Ending a child this process started and still holds, with its group: SIGTERM, then SIGKILL once the grace passes while any of the group is left. The child's pid cannot belong to another process yet
// (it is not reaped while this process holds it, and its group lives while a member does), so no start-time check is needed. Shared by `heavy run`, `turn run` and the job runners (jobs/proc.ts).

export async function endGroup(child: ChildProcess, o: { group: boolean; graceMs: number; sleep?: (ms: number) => Promise<void>; /** Sends the signal; the guarded one by default. */ send?: (target: number, signal: Signal) => void }): Promise<void> {
	const pid = child.pid;
	if (pid === undefined) return;
	const sleep = o.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms).unref()));
	const alive = () => { try { process.kill(o.group ? -pid : pid, 0); return true; } catch { return false; } };
	const signal = (name: "SIGTERM" | "SIGKILL") => { try { if (o.group) (o.send ?? sendSignal)(-pid, name); else child.kill(name); } catch { /* gone */ } };
	signal("SIGTERM");
	for (const end = Date.now() + o.graceMs; alive() && Date.now() < end;) await sleep(50);
	if (alive()) signal("SIGKILL");
}

const psGroups = () => String(execFileSyncExe("ps", ["-A", "-o", "pgid=,stat="], { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C" } }));
/** Whether a process of the group still runs. A zombie does not: in a container nobody may ever reap one. A group that is gone costs no process; for one that answers, `ps` tells its zombies apart, and a table that cannot be read counts as running. */
export function groupRuns(pgid: number, table: () => string = psGroups): boolean {
	try {
		process.kill(-pgid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
	}
	try {
		return table().split("\n").some((line) => { const m = /^\s*(\d+)\s+(\S)/.exec(line); return m !== null && Number(m[1]) === pgid && m[2] !== "Z"; });
	} catch {
		return true;
	}
}
/** Waits up to `ms` for the group to end; whether nothing of it runs. */
export async function groupEnds(pgid: number, ms: number, every = 50): Promise<boolean> {
	for (const end = Date.now() + ms; Date.now() < end; await new Promise<void>((done) => setTimeout(done, every))) {
		try { process.kill(-pgid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; }
	}
	return !groupRuns(pgid);
}
