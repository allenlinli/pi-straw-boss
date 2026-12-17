import { resolve } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { encodeHostValue, HOST_ERROR_CHARS } from "@weihung1017/maestro/core/host-text";
import { freshLaunchPlan, record } from "./resume-launch.ts";
import { controlsHost } from './rotation.ts';
import { resumeMark, resumeTranscript, transcriptError, type ResumeMark } from "./resume-transcript.ts";

type Send = ExtensionAPI['sendMessage'];
type Ctx = Parameters<ToolDefinition['execute']>[4];
type Json = Record<string, unknown>;
interface Resume { callId: string; mark: ResumeMark; input: Json; ctx: Ctx; parent: string; file?: string; name?: unknown }
const deliveryError = (e: unknown) => console.warn("[pi-straw-boss] could not deliver resume outcome:", e);
const started = (d: unknown): d is Json & {id: string} => record(d) && d.status === "started" && typeof d.id === "string" && !!d.id && !d.launchFailure;

/** A very fast child can end inside Maestro's launch, before its acknowledgement supplies the ID. Hold matching ends only until that execute returns (success, refusal or throw). Names/files delay a send; only a confirmed ID can trigger a replacement. */
function starting() {
	const opening = new Set<{matches(d: Json): boolean; held: ((owner: string) => void)[]}>();
	return {
		busy: () => opening.size > 0,
		open(owner: string, matches: (d: Json) => boolean) {
			const slot = {matches, held: [] as ((owner: string) => void)[]}; opening.add(slot);
			return () => { opening.delete(slot); for (const send of slot.held) send(owner); };
		},
		hold(d: Json, send: (owner: string) => void) {
			for (const slot of opening) if (slot.matches(d)) { slot.held.push(send); return true; }
			return false;
		},
	};
}

/** Maestro acknowledges immediately and delivers the end later. Only a started resume of this API may launch a replacement. */
export function resumeFallback(pi: ExtensionAPI, deliver: (...args: [...Parameters<Send>, deferred?: boolean]) => void) {
	// Once Maestro has returned, a throwing send is ours to retry, in the same parent only.
	const retry = new Map<() => void, string>();
	let checking = 0;
	pi.on('agent_settled', (event, ctx) => {
		if (!event.aborted && controlsHost(ctx.sessionManager, pi)) for (const [send, owner] of retry) if (ctx.sessionManager.getSessionId() === owner) { send(); retry.delete(send); }
	});
	const deferred = (owner: string, ...args: Parameters<Send>) => {
		const send = () => deliver(args[0], args[1], true);
		try { send(); } catch (e) { retry.set(send, owner); deliveryError(e); }
	};
	const resumed = new Map<string, Resume>(), opening = starting();
	// Pi names a nested call <parent tool call ID>/<n>. When its engine acknowledges, announce the fresh child before any slow tool_result observers or the new child's end.
	const launching = new Map<string, { note(ack: unknown): void; checkRole(): void }>();
	function watch(resume: boolean, callId: string, input: Json, ctx: Ctx) {
		if (!resume) {
			const at = callId.lastIndexOf("/"), plan = at < 0 ? undefined : launching.get(callId.slice(0, at));
			if (!plan) return;
			plan.checkRole(); // admission hooks can wait before Maestro reads the named role
			const release = opening.open(ctx.sessionManager.getSessionId(), d => d.name === input.name);
			return (ack: unknown) => { try { plan.note(ack); } finally { release(); } };
		}
		const mark = typeof ctx.executeTool === "function" && resumeMark(input.sessionPath);
		if (!mark) return;
		const parent = ctx.sessionManager.getSessionId(), release = opening.open(parent, d => typeof d.sessionFile === "string" && resolve(d.sessionFile) === mark.file);
		return (ack: unknown) => {
			if (started(ack)) resumed.set(ack.id, { callId, mark, input, ctx, parent, file:ctx.sessionManager.getSessionFile(), name:ack.name });
			release();
		};
	}
	const send = (message: Parameters<Send>[0], options?: Parameters<Send>[1], owner?: string) => {
		const d = message.details;
		if ((message.customType !== "subagent_result" && message.customType !== "subagent_ping") || !record(d) || typeof d.id !== "string") return deliver(message, options);
		if (opening.hold(d, parent => send(message, options, parent))) return;
		const run = resumed.get(d.id);
		const forward = () => owner === undefined ? deliver(message, options) : deferred(owner, message, options);
		if (!run) return forward();
		resumed.delete(d.id); // consume before any I/O; the replacement is a fresh launch, never registered here
		if (message.customType !== "subagent_result" || (run.name !== undefined && run.name !== d.name) || d.error !== undefined || d.cancellation !== undefined || d.exitCode === 130 || !transcriptError(d.errorMessage) || typeof d.name !== "string" || typeof d.sessionFile !== "string" || resolve(d.sessionFile) !== run.mark.file) return forward();
		const {ctx, mark, input, callId} = run, name = d.name;
		const error = d.errorMessage;
		const head = `Straw Boss: ${encodeHostValue(name)} resume failed; `;
		let announced = false;
		const note = (ack: unknown) => {
			if (announced || !started(ack)) return;
			const freshLaunch = { id: ack.id, name, sessionFile: ack.sessionFile, launchScriptFile: ack.launchScriptFile };
			const line = `${head}fresh child started (${encodeHostValue(ack.id)}).`;
			announced = true; // a notice that throws must not turn an acquired child into a failed tool acknowledgement
			deferred(run.parent, {...message, content:line, details:{...d, resultContent:line, freshLaunch}}, {triggerTurn:false});
		};
		const launch = async () => {
			// Pi's tool pipeline, not ToolDefinition.execute: it checks permissions, binds the todo and claims or refuses the worker's grant as for any normal launch.
			let old;
			try {
				old = await resumeTranscript(mark, error);
				if (!controlsHost(ctx.sessionManager, pi) || ctx.sessionManager.getSessionId() !== run.parent || ctx.sessionManager.getSessionFile() !== run.file) old = undefined;
			} catch { old = undefined; } // retired parent or unreadable transcript: no proof the resume did no work
			if (!old) return deferred(run.parent, message, options);
			try {
				const { args, checkRole } = freshLaunchPlan(pi, ctx, mark, input, name, old);
				launching.set(callId, { note, checkRole });
				const outcome = await ctx.executeTool("subagent", args);
				if (outcome.isError) {
					const reason = outcome.result.content.flatMap(b => b.type === "text" ? [b.text] : []).join(" ").replace(/, then call subagent again with the same name\.$/, ".");
					throw new Error(`${reason || "launch refused"} After the grant, repeat the same subagent_resume call; sb then starts the fresh child with the saved settings and brief.`);
				}
				note(outcome.result.details);
				if (!announced) throw new Error(outcome.result.content.flatMap(b => b.type === "text" ? [b.text] : []).join(" ") || "no start acknowledgement");
			} catch (e) {
				if (!announced) {
					const line = `${head}fresh launch not confirmed: ${encodeHostValue(e instanceof Error ? e.message : String(e), HOST_ERROR_CHARS)}`;
					deferred(run.parent, {...message, content:line, details:{...d, resultContent:line}}, options);
				}
			} finally { launching.delete(callId); }
		};
		checking++;
		void launch().catch(deliveryError).finally(() => { checking--; });
	};
	// A scan, acquired nested launch or failed send still needs this exact tool context. Do not retire it mid-flight.
	return { watch, send, busy: () => opening.busy() || checking > 0 || retry.size > 0 };
}
