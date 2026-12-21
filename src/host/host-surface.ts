// Copied from pi-herdr-agents f1590cb, without the Core provider (MIT, Copyright (c) 2026 Giuseppe Rodriguez); see NOTICE.md.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HerdrBinding } from "@weihung1017/maestro/core/config/herdr-config";
import type { PaneConfig } from "@weihung1017/maestro/core/config/pane-config";
import type { SurfaceProvider } from "@weihung1017/maestro/core/surface-provider";
import type { ScriptShellResolver } from "@weihung1017/maestro/core/script-launch";
import { HerdrSurfaceProvider } from "./herdr/herdr-surface-provider.ts";
import { orcaContext } from "./orca-cli.ts";
import { OrcaProvider } from "./orca.ts";
import { createPiScriptShellResolver } from "@weihung1017/maestro/adapters/pi/script-shell";
import type { PiLaunchSnapshot } from "@weihung1017/maestro/runtime/pi-run-session-types";
import type { HostSurfaceBinding } from "@weihung1017/maestro/runtime/host-surface-binding";
import {
	herdrMarkerWriter,
	herdrMarkerSessionReader,
} from "./marker-transport.ts";

/** Both split providers use Maestro's non-native launch path, never Herdr Core. */
export function resolveHerdrBinding(): HerdrBinding {
	return { backend: "legacy" };
}
export function createHerdrProvider(
	_binding: HerdrBinding,
	paneConfig: PaneConfig,
	resolveScriptShell?: ScriptShellResolver,
): SurfaceProvider {
	return new HerdrSurfaceProvider({ paneConfig, resolveScriptShell });
}

/**
 * The Herdr provider one launch types its script through. On Windows it
 * resolves bash from the launching session's own settings and trust decision;
 * a snapshot without them is untrusted.
 */
export function createLaunchSurfaceProvider(
	snapshot: PiLaunchSnapshot,
): HerdrSurfaceProvider {
	return new HerdrSurfaceProvider({
		paneConfig: snapshot.paneConfig,
		resolveScriptShell: createPiScriptShellResolver(
			snapshot.scriptShell ?? {
				cwd: snapshot.parent.cwd,
				projectTrusted: false,
			},
		),
	});
}

// Maestro retains the owner on /reload but calls the new binding for each launch. A process has
// one run session; its Orca owner must also own the splits that later cancellation will name.
const OWNER = Symbol.for("pi-straw-boss/orca-owner/v1");
const owners = globalThis as typeof globalThis & { [OWNER]?: OrcaProvider };

// A reload adopts the existing provider. Capture it, so a retired API cannot stop a new owner.
export function registerOrcaQuit(pi: ExtensionAPI) {
	const stop = owners[OWNER]?.stopLinks;
	if (stop) pi.on("session_shutdown", event => { if (event.reason === "quit") stop(); });
}

export const hostSurfaceBinding: HostSurfaceBinding = {
	resolve: resolveHerdrBinding,
	createProvider(binding, paneConfig, resolveScriptShell) {
		owners[OWNER]?.stopLinks?.(); // A provider from before this feature may still own the global slot.
		const context = orcaContext();
		if (context) return owners[OWNER] = new OrcaProvider(context, paneConfig.maxPerTab);
		delete owners[OWNER];
		return createHerdrProvider(binding, paneConfig, resolveScriptShell);
	},
	createLaunchProvider(snapshot) {
		const context = orcaContext();
		if (owners[OWNER]) {
			if (context && "sessionId" in context && snapshot.parent.cwd !== context.cwd)
				throw new Error("Orca chat launch requires the original worktree as the parent cwd");
			return owners[OWNER];
		}
		if (context) throw new Error("Restart Pi to switch the terminal host to Orca");
		return createLaunchSurfaceProvider(snapshot);
	},
	markers() {
		if (owners[OWNER] || orcaContext()) return undefined;
		const path = process.env.HERDR_SOCKET_PATH;
		return path
			? {
					write: herdrMarkerWriter(path),
					readSession: herdrMarkerSessionReader(path),
				}
			: undefined;
	},
};
