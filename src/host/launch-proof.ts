import { basename, dirname, join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { RunningSubagent, SubagentRuntime } from '@weihung1017/maestro/pi/subagents/state';

// The controller can import this without loading the engine. Maestro replaces a row on model fallback, keeping the public id.
export function hostRows() {
	return (globalThis as unknown as Record<symbol, SubagentRuntime | undefined>)[Symbol.for('pi-subagents/runtime')]?.runningSubagents;
}
export interface Launch { id: string; name: string; file: string; scripts: Set<string> }
type Manager = ExtensionContext['sessionManager'];
const folder = (sm: Manager) => join(sm.getSessionDir(), 'artifacts', sm.getSessionId(), 'subagent-scripts');

/** Only the original host can vouch for the acknowledgement. A successor may add its own fallback script path, not replace the launch with a copied entry. */
export function launches(sm: Manager, inherited?: ReadonlyMap<string, Launch>): Map<string, Launch> {
	const scripts = folder(sm), owned = new Map<string, Launch>();
	for (const e of sm.getEntries()) {
		// Pi doesn't append nested tool results. The failed resume's notice carries its replacement's acknowledgement.
		const ack = e.type === 'custom_message' && e.customType === 'subagent_result' ? (e.details as { freshLaunch?: unknown } | undefined)?.freshLaunch
			: e.type === 'message' && e.message.role === 'toolResult' && !e.message.isError && (e.message.toolName === 'subagent' || e.message.toolName === 'subagent_resume') ? e.message.details : undefined;
		const d = ack as { id?: string; name?: string; sessionFile?: string; sessionPath?: string; launchScriptFile?: string } | undefined;
		const file = d?.sessionFile ?? d?.sessionPath;
		if (!d || typeof d.id !== 'string' || !d.id || typeof d.name !== 'string' || !d.name || typeof file !== 'string' || !file || typeof d.launchScriptFile !== 'string' || dirname(d.launchScriptFile) !== scripts) continue;
		owned.set(d.id, { id: d.id, name: d.name, file, scripts: new Set([d.launchScriptFile]) });
	}
	for (const [id, launch] of inherited ?? []) {
		const paths = new Set(launch.scripts);
		for (const path of launch.scripts) paths.add(join(scripts, basename(path)));
		owned.set(id, { ...launch, scripts: paths });
	}
	return owned;
}

export function matchesLaunch(launch: Launch, row?: RunningSubagent): row is RunningSubagent {
	return row?.id === launch.id && row.name === launch.name && !!row.launchScriptFile && launch.scripts.has(row.launchScriptFile);
}
