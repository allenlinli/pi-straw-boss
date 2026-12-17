import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { instanceOf, socketCall } from "./net-view.mjs";

const TOKEN = "sb_tasks_origin";
const ORIGIN = "SB_TASKS_ORIGIN_TERMINAL";
const ORIGIN_PANE = "SB_TASKS_ORIGIN_PANE";

export function contextPane(env) {
	const raw = env.HERDR_PLUGIN_CONTEXT_JSON;
	const id = raw ? JSON.parse(raw)?.focused_pane_id : undefined;
	return typeof id === "string" && id ? id : undefined;
}

const belongsTo = (pane, origin) => pane.pane_id !== origin.pane_id && !pane.agent && pane.tokens?.[TOKEN] === origin.terminal_id;
const noLock = (_, run) => run();

// Herdr launches one process per press. A server-instance-scoped mkdir queues a
// second press until the first has published its panel, without locking other origins.
export function toggleLock(dir, instance, pause = delay) {
	return async (terminal, run) => {
		const key = createHash("sha256").update(instance).update("\0").update(terminal).digest("hex").slice(0, 32);
		const path = join(dir, `tasks-toggle-${key}`), deadline = Date.now() + 40_000;
		for (;;) {
			try { await mkdir(path); break; }
			catch (error) {
				if (error.code !== "EEXIST") throw error;
				if (Date.now() >= deadline) throw new Error("Toggle Tasks: another press did not finish for this pane.");
				await pause(50);
			}
		}
		try { return await run(); }
		finally { await rmdir(path); }
	};
}

export async function toggle({ call, plugin, target, platform = process.platform, note = console.error, lock = noLock }) {
	const { panes } = await call("pane.list", {});
	const focused = target ? [] : panes.filter(p => p.focused === true);
	const origin = target ? panes.find(p => p.pane_id === target) : focused.length === 1 ? focused[0] : undefined;
	const ignored = () => { note("Toggle Tasks: focus a Pi pane first."); return "ignored"; };
	if (!origin || origin.agent !== "pi" || !origin.terminal_id || !origin.workspace_id || !origin.tab_id) return ignored();
	return lock(origin.terminal_id, async () => {
		// Both the origin and its ownership must still be current after waiting.
		const { panes } = await call("pane.list", {});
		if (!panes.some(p => p.pane_id === origin.pane_id && p.terminal_id === origin.terminal_id && p.tab_id === origin.tab_id && p.agent === "pi")) return ignored();
		const panel = panes.find(p => belongsTo(p, origin));
		if (panel) {
			await call("plugin.pane.close", { pane_id: panel.pane_id });
			return "closed";
		}
		await openPanel({ call, plugin, origin, platform, note });
		return "opened";
	});
}

async function openPanel({ call, plugin, origin, platform, note }) {
	const entrypoint = platform === "win32" ? "tasks-panel-windows" : "tasks-panel";
	// Herdr 0.9.5 can launch a native argv pane or set the split ratio, not both
	// in one open. Launch in a new background tab, then move that pane into the
	// target split by ID with its final ratio. A positional resize could resize a
	// different divider if a sibling closed while our request was in flight.
	const { plugin_pane: opened } = await call("plugin.pane.open", {
		plugin_id: plugin, entrypoint, placement: "tab", workspace_id: origin.workspace_id, focus: false,
		env: { [ORIGIN]: origin.terminal_id, [ORIGIN_PANE]: origin.pane_id },
	});
	const id = opened?.pane?.pane_id;
	if (opened?.plugin_id !== plugin || opened.entrypoint !== entrypoint || !id || id === origin.pane_id) throw new Error("Toggle Tasks: Herdr did not return a new Tasks pane.");
	const restoreFocus = async pane => {
		if (pane?.focused && (await call("pane.current", {})).pane?.pane_id === id) await call("pane.focus", { pane_id: origin.pane_id });
	};
	try {
		if (opened.pane.workspace_id !== origin.workspace_id || opened.pane.tab_id === origin.tab_id) throw new Error("Toggle Tasks: Herdr did not open a separate background tab.");
		await restoreFocus(opened.pane);
		const { move_result: moved } = await call("pane.move", {
			pane_id: id, focus: false,
			destination: { type: "tab", tab_id: origin.tab_id, target_pane_id: origin.pane_id, split: "right", ratio: 0.7 },
		});
		if (!moved?.changed || moved.pane?.pane_id !== id || moved.pane?.terminal_id !== opened.pane.terminal_id || moved.pane?.tab_id !== origin.tab_id) {
			throw new Error(`Toggle Tasks: Herdr did not move the new pane into the requested split${moved?.reason ? ` (${moved.reason})` : ""}.`);
		}
		await restoreFocus(moved.pane);
		await call("pane.report_metadata", { pane_id: id, source: `plugin:${plugin}`, tokens: { [TOKEN]: origin.terminal_id } });
	} catch (error) {
		// Within one workspace the pane ID survives the move. Close only that new plugin pane.
		try { await call("plugin.pane.close", { pane_id: id }); }
		catch (closeError) { if (closeError.code !== "plugin_pane_not_found") note(`Toggle Tasks: could not close the new Tasks pane: ${closeError.message}`); }
		throw error;
	}
}

// A transient Herdr error is not proof of removal. Only a missing pane or a
// changed pane/terminal identity ends this panel.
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
	const id = env[ORIGIN_PANE], terminal = env[ORIGIN], socket = env.HERDR_SOCKET_PATH;
	if (!id || !terminal || !socket) throw new Error("Tasks panel: no Herdr origin pane context.");
	const call = socketCall(socket);
	return () => panelOrigin(call, id, terminal);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const env = process.env, plugin = env.HERDR_PLUGIN_ID, socket = env.HERDR_SOCKET_PATH, dir = env.HERDR_PLUGIN_STATE_DIR;
		if (!plugin || !socket || !dir) throw new Error("Toggle Tasks must run as a Herdr plugin action.");
		await toggle({ call: socketCall(socket), plugin, target: contextPane(env), lock: toggleLock(dir, `${socket}:${instanceOf(socket)}`) });
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
