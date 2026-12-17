import { hostCancel, hostChildren } from "./park.ts";
import { controlsHost, type HostManager } from "./rotation.ts";

/** The main and host load as separate extensions. They share a manager, not an API:
 * the main's own start/shutdown fence retires its callbacks, even on a same-file reload. */
export function hostCaller(sm: HostManager, live: () => boolean) {
	const file = sm.getSessionFile(), id = sm.getSessionId();
	const active = () => {
		try { return live() && sm.getSessionId() === id && sm.getSessionFile() === file && controlsHost(sm); }
		catch { return false; }
	};
	return { active, children: () => hostChildren(sm), cancel: (run: string) => hostCancel(run, sm) };
}
