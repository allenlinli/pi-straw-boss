// Herdr 0.9.5's plugin split launches argv directly (no shell input) but opens at 50/50.
// Set the ratio on the split containing exactly the origin and its new panel.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { socketCall } from "./net-view.mjs";

const TOKEN = "sb_tasks_origin";
const ORIGIN = "SB_TASKS_ORIGIN_TERMINAL";

export function contextPane(env) {
	const raw = env.HERDR_PLUGIN_CONTEXT_JSON;
	const id = raw ? JSON.parse(raw)?.focused_pane_id : undefined;
	return typeof id === "string" && id ? id : undefined;
}

function splitPath(node, left, right) {
	if (node?.type !== "split") return undefined;
	if (node.direction === "right" && node.first?.type === "pane" && node.first.pane_id === left && node.second?.type === "pane" && node.second.pane_id === right) return [];
	const first = splitPath(node.first, left, right);
	if (first) return [false, ...first];
	const second = splitPath(node.second, left, right);
	if (second) return [true, ...second];
}

const belongsTo = (pane, origin) => pane.pane_id !== origin.pane_id && !pane.agent && pane.tokens?.[TOKEN] === origin.terminal_id;

export async function toggle({ call, plugin, target, platform = process.platform, note = console.error }) {
	const { panes } = await call("pane.list", {});
	const focused = target ? [] : panes.filter(p => p.focused === true);
	const origin = target ? panes.find(p => p.pane_id === target) : focused.length === 1 ? focused[0] : undefined;
	if (!origin || origin.agent !== "pi" || !origin.terminal_id) {
		note("Toggle Tasks: focus a Pi pane first.");
		return "ignored";
	}
	const panel = panes.find(p => belongsTo(p, origin));
	if (panel) {
		await call("plugin.pane.close", { pane_id: panel.pane_id });
		return "closed";
	}
	const entrypoint = platform === "win32" ? "tasks-panel-windows" : "tasks-panel";
	const { plugin_pane: opened } = await call("plugin.pane.open", {
		plugin_id: plugin,
		entrypoint,
		placement: "split",
		target_pane_id: origin.pane_id,
		direction: "right",
		focus: false,
		env: { [ORIGIN]: origin.terminal_id },
	});
	const id = opened?.pane?.pane_id;
	if (opened?.plugin_id !== plugin || opened.entrypoint !== entrypoint || !id || id === origin.pane_id) throw new Error("Toggle Tasks: Herdr did not return a new Tasks pane.");
	try {
		if (opened.pane.tab_id !== origin.tab_id) throw new Error("Toggle Tasks: Herdr opened the panel in another tab.");
		if (opened.pane.focused && (await call("pane.current", {})).pane?.pane_id === id) await call("pane.focus", { pane_id: origin.pane_id });
		const { layout } = await call("layout.export", { pane_id: id });
		const path = splitPath(layout?.root, origin.pane_id, id);
		if (!path) throw new Error("Toggle Tasks: the origin and its panel no longer share a split.");
		await call("layout.set_split_ratio", { pane_id: id, path, ratio: 0.7 });
		await call("pane.report_metadata", { pane_id: id, source: `plugin:${plugin}`, tokens: { [TOKEN]: origin.terminal_id } });
	} catch (error) {
		// Roll back only the pane just opened, never an adjacent shell or another Tasks pane.
		try { await call("plugin.pane.close", { pane_id: id }); }
		catch (closeError) { if (closeError.code !== "plugin_pane_not_found") note(`Toggle Tasks: could not close the new Tasks pane: ${closeError.message}`); }
		throw error;
	}
	return "opened";
}

// The pane command probes its origin, never the globally focused pane. An API failure is
// not proof of removal; only a missing pane or a changed pane/terminal identity ends it.
export async function panelOrigin(call, pane_id, terminal) {
	try {
		const { pane } = await call("pane.get", { pane_id });
		if (typeof pane?.pane_id !== "string" || typeof pane.terminal_id !== "string") return { kind: "unavailable" };
		if (pane.pane_id !== pane_id || pane.terminal_id !== terminal) return { kind: "gone" };
		return { kind: "present", file: pane.agent === "pi" ? pane.agent_session?.value : undefined };
	} catch (error) {
		return { kind: error.code === "pane_not_found" ? "gone" : "unavailable" };
	}
}

export function originProbe(env) {
	const id = contextPane(env), terminal = env[ORIGIN], socket = env.HERDR_SOCKET_PATH;
	if (!id || !terminal || !socket) throw new Error("Tasks panel: no Herdr origin pane context.");
	const call = socketCall(socket);
	return () => panelOrigin(call, id, terminal);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const env = process.env;
		if (!env.HERDR_PLUGIN_ID || !env.HERDR_SOCKET_PATH) throw new Error("Toggle Tasks must run as a Herdr plugin action.");
		await toggle({ call: socketCall(env.HERDR_SOCKET_PATH), plugin: env.HERDR_PLUGIN_ID, target: contextPane(env) });
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
