/** An activity mark describes the work, not the right to control it. */
export type Mark = "working" | "waiting" | "idle" | "done" | "error" | "unknown" | "commanding";

/** A question takes precedence even while the session reports a busy turn. */
export function sessionActivity(observed: Mark, busy: boolean | undefined): Mark {
	if (observed === "waiting" || busy === undefined) return observed;
	return busy ? "working" : "idle";
}

/** An idle session commands the work of its active children and monitors. */
export function commanding(mark: Mark, subs: Mark[], monitoring = false): Mark {
	if (mark !== "idle") return mark;
	return monitoring || subs.some(m => m === "working" || m === "waiting" || m === "commanding") ? "commanding" : mark;
}

interface ChildFacts {
	/** Missing pi and a pi with unknown activity are different observations. */
	pi: Mark | undefined;
	recorded: "question" | "completion" | undefined;
	persistent: boolean;
	transferred: boolean;
}

interface ChildActivity {
	mark: Mark;
	ended: boolean;
	finished: boolean;
}

/** A missing pi ends the display without establishing completion. Neither flag proves delivery of a result. */
export function childActivity({ pi, recorded, persistent, transferred }: ChildFacts): ChildActivity {
	const active = pi === "working" || pi === "commanding";
	// A persistent specialist can start another task after its recorder stopped at completion.
	const finished = recorded === "completion" && !(persistent && active);
	const ended = pi === undefined || finished;
	if (pi === undefined || (finished && active)) return { mark: "done", ended, finished };
	const held = transferred && recorded === "question" && pi === "idle";
	return { mark: held ? "waiting" : pi, ended, finished };
}

interface TowerFacts {
	running: boolean;
	conversationIdle: boolean;
	closing: boolean;
}

/** A service can outlive its run. An idle conversation counts as work again while closing. */
export function towerActivity(role: "head" | "workspace", observed: Mark, service: TowerFacts | undefined): Mark {
	if (!service) return role === "head" ? "idle" : observed;
	if (!service.running) return observed === "commanding" ? observed : "idle";
	if (observed !== "idle" && observed !== "unknown") return observed;
	return service.conversationIdle && !service.closing ? "idle" : "working";
}
