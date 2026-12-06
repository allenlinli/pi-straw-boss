import type { ChildProcess } from "node:child_process";
import { sendSignal } from "./kill.ts";

// Ending a child this process started and still holds, with its group: SIGTERM, then SIGKILL once the grace passes while any of the group is left. The child's pid cannot belong to another process yet
// (it is not reaped while this process holds it, and its group lives while a member does), so no start-time check is needed. Shared by `heavy run` and the job runners (jobs/proc.ts).

export async function endGroup(child: ChildProcess, o: { group: boolean; graceMs: number; sleep?: (ms: number) => Promise<void> }): Promise<void> {
	const pid = child.pid;
	if (pid === undefined) return;
	const sleep = o.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms).unref()));
	const alive = () => { try { process.kill(o.group ? -pid : pid, 0); return true; } catch { return false; } };
	const signal = (name: "SIGTERM" | "SIGKILL") => { try { if (o.group) sendSignal(-pid, name); else child.kill(name); } catch { /* gone */ } };
	signal("SIGTERM");
	for (const end = Date.now() + o.graceMs; alive() && Date.now() < end;) await sleep(50);
	if (alive()) signal("SIGKILL");
}
