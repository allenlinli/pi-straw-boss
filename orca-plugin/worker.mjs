import { homedir } from "node:os";
import { join } from "node:path";
import { inventory, snapshot } from "./tree.mjs";

let stop;
export default function activate(orca) {
	deactivate();
	stop = start(orca, join(homedir(), ".pi", "agent"), Date.now);
}
export function deactivate() {
	stop?.();
	stop = undefined;
}

export function start(orca, root, now) {
	const subscriptions = [];
	let closed = false, timer, revision = 0, click = 0, request = 0;
	let ids = new Map(), targets = new Map();
	function changed() {
		revision++;
		if (closed || timer) return;
		timer = setTimeout(() => {
			timer = undefined;
			if (!closed) void Promise.resolve(orca.panels.post("net.changed", {})).catch(() => {});
		}, 200);
	}
	for (const event of ["workspace.created", "workspace.removed", "workspace.changed", "agent.status.changed"])
		subscriptions.push(orca.events.on(event, changed));
	const scan = signal => inventory((method, input) => orca.host.call(method, input, { signal }));
	subscriptions.push(orca.panels.handle("net.tree", async (_, { signal }) => {
		const seq = ++request;
		try {
			const live = await scan(signal);
			if (!closed && !signal.aborted && seq === request) {
				const data = snapshot(live, root, now, ids);
				ids = data.ids;
				targets = data.targets;
				return data.tree;
			}
		} catch {
			if (seq === request) { ids.clear(); targets.clear(); }
		}
		return { offline: true, projects: [] };
	}));
	subscriptions.push(orca.panels.handle("net.focus", async (input, { signal }) => {
		const id = input?.id, handle = targets.get(id), before = revision, seq = ++click;
		if (handle && !closed && !signal.aborted) {
			try {
				const live = await scan(signal);
				if (!closed && !signal.aborted && seq === click && before === revision && targets.get(id) === handle &&
					snapshot(live, root, now, ids).targets.get(id) === handle) {
					const result = await orca.host.call("terminal.focus", { terminalId: handle }, { signal });
					return { focused: result.focused === true };
				}
			} catch { /* Do not return host errors or paths to the frame. */ }
		}
		return { focused: false };
	}));
	return () => {
		closed = true;
		clearTimeout(timer);
		ids.clear(); targets.clear();
		for (const sub of subscriptions.splice(0)) sub?.dispose?.();
	};
}
