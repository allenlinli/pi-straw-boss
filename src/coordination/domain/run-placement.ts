// The seat belongs to the service. A viewer occupies it even though the run itself is a server child.
interface WakeFacts {
	readonly hasPane: boolean;
	readonly headless: boolean;
	readonly reopenViewer: boolean | undefined;
}

/** Both local and ally wakes wait for a missing seat before taking a slot. Read only the facts needed. */
export function missingRunSeat(f: WakeFacts): "pane" | "viewer" | undefined {
	if (f.hasPane) return;
	if (!f.headless) return "pane";
	return f.reopenViewer ? "viewer" : undefined;
}

type Placement = "server-child" | "pane";
interface LaunchFacts {
	readonly activeHeadless: boolean | undefined;
	readonly configuredHeadless: boolean;
}

/** An ally that skipped its split is already committed to a child. Otherwise the setting at launch decides. */
export function launchPlacement(f: LaunchFacts): Placement {
	return f.activeHeadless || f.configuredHeadless ? "server-child" : "pane";
}

interface RecordedFacts {
	readonly headless: boolean | undefined;
	readonly hasPane: boolean;
	readonly pid: number | undefined;
	readonly claimed: boolean | undefined;
}

/** Older builds could record a tabless start before marking the child. Even PID zero counts as recorded. */
export function recordedPlacement(f: RecordedFacts): Placement | "legacy-child" {
	if (f.headless) return "server-child";
	if (!f.hasPane && f.pid === undefined && !f.claimed) return "legacy-child";
	return "pane";
}

type RestartPlan =
	| { server: "drain"; terminal: "continue" }
	| { server: "reconnect"; terminal: "finish" };

/** Live runs follow the process that owns them, regardless of the current setting or a viewer pane. */
export function restartPlan(headless: boolean | undefined): RestartPlan {
	return headless ? { server: "drain", terminal: "continue" } : { server: "reconnect", terminal: "finish" };
}

/** An ally pane is never a restored standing pane. */
export function rememberRunPane(f: { readonly kind: "local" | "ally"; readonly headless: boolean | undefined }): boolean {
	return f.kind !== "ally" && restartPlan(f.headless).terminal === "finish";
}
