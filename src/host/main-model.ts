import { parseExactModelRef } from "@weihung1017/maestro/core/routing";
import { sessionModelRegistry } from "@weihung1017/maestro/pi/subagents/model-registry";
import { definePicker, type PickContext, validateThinkingBias } from "pi-jev-picks";
import { checkThinking, isCandidateList, type MainLaunch, type PickedLaunch, type PickSource, recordedLaunch, type SkipReason } from "./main-launch.ts";
import { openTopicParts } from "../topictower.ts";
import type { TopicInput } from "../topic.ts";
import { mainFacts, type MainFacts } from "./main-facts.ts";
import type { Reach } from "../reach.ts";

// Rank suggestions only. Pi accepts fuzzy --model values; never send one to the launcher.
function distance(a: string, b: string): number {
	if (a && b.includes(a)) return 0;
	const row = Array.from({ length: a.length + 1 }, (_, i) => i);
	for (let i = 0; i < b.length; i++) {
		let previous = row[0]!;
		row[0] = i + 1;
		for (let j = 1; j <= a.length; j++) {
			const old = row[j]!;
			row[j] = Math.min(old + 1, row[j - 1]! + 1, previous + Number(a[j - 1] !== b[i]));
			previous = old;
		}
	}
	return row[a.length]!;
}

/** Only pi sees the authenticated, scoped subagent catalogue. Check before moving todos or sending a tower run's call to the server. */
export function checkMainModel(ctx: PickContext | undefined, { model, role, thinking, thinkingBias }: { model?: unknown; role?: unknown; thinking?: unknown; thinkingBias?: unknown }): void {
	checkThinking(model, thinking, thinkingBias);
	if (model === undefined) return;
	if (role !== undefined) throw new Error("model is for a new main only: omit role");
	const available = ctx?.modelRegistry ? sessionModelRegistry(ctx).available() : [];
	const refs = available.map(m => `${m.provider}/${m.id}`);
	const match = typeof model === "string" ? available[refs.indexOf(model)] : undefined;
	if (match) {
		if (!match.reasoning && needsReasoning(thinking, thinkingBias)) throw new Error(`${model} does not support reasoning: omit thinking or use off`);
		return;
	}
	const query = String(model).slice(0, 200).toLowerCase();
	const closest = refs.map(ref => ({ ref, score: distance(query, ref.toLowerCase()) }))
		.sort((a, b) => a.score - b.score).slice(0, 5).map(x => x.ref);
	throw new Error(`Expected an exact authenticated provider/model-id, got ${JSON.stringify(model).slice(0, 200)}. ${closest.length ? `Closest matches: ${closest.join(", ")}` : "No authenticated models are available."}`);
}

interface MainState { topic: ReturnType<typeof openTopicParts>; kind: "standing" | "coordinator"; sender: MainFacts["sender"] }
interface MainResult extends Omit<MainLaunch, "model"> { model?: string | string[] }
const needsReasoning = (thinking: unknown, bias: unknown) => bias !== undefined || (thinking !== undefined && thinking !== "off");

export const mainModel = definePicker<MainState, MainResult>({
	name: "mainModel",
	defaults: {
		instructions: "Choose the category whose description fits the new main agent's topic. Choose none when no category clearly fits.",
		classifier: ["typesafe/jev-latest", "openrouter/typesafe/jev-1.13"], minProbability: 0.5, timeoutMs: 6000, criteria: {}, fallback: {},
	},
	validate(value) {
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Give an object with model and optional thinking or thinkingBias, or {}");
		for (const key of Object.keys(value)) if (!["model", "thinking", "thinkingBias"].includes(key)) throw new Error(`Unknown field ${key}: use model, thinking or thinkingBias`);
		const result = value as MainResult;
		const { model, thinking, thinkingBias } = result;
		if (model !== undefined && !isCandidateList(typeof model === "string" ? [model] : model))
			throw new Error("Expected an exact provider/model-id or a nonempty list of distinct exact provider/model-ids");
		checkThinking(model, thinking, thinkingBias);
		return result.thinkingBias === undefined ? result : { ...result, thinkingBias: validateThinkingBias(result.thinkingBias) };
	},
});

// Check spelling against the full catalog, not the session's scope or credentials.
export function mainModelWarning(ctx: PickContext, folder: string): string | undefined {
	const { criteria, fallback } = mainModel.load(ctx, folder);
	const warnings: string[] = [];
	function inspect(path: string, { model }: MainResult) {
		if (model === undefined) return;
		for (const ref of typeof model === "string" ? [model] : model) {
			const { provider, modelId } = parseExactModelRef(ref)!;
			if (!ctx.modelRegistry.find(provider, modelId)) warnings.push(`Warning: jev-picks.json: mainModel.${path}: ${ref} is not in the model registry`);
		}
	}
	for (const [key, criterion] of Object.entries(criteria)) inspect(`criteria.${key}.result`, criterion.result);
	inspect("fallback", fallback);
	return warnings.join("\n") || undefined;
}

/** Resolve once, after classification. Only the audit carries the list across run-tool. */
function resolvePick(ctx: PickContext, { model, ...effort }: MainResult, pick: PickSource): PickedLaunch {
	if (model === undefined) return { pick };
	const candidates = typeof model === "string" ? [model] : model;
	const registry = sessionModelRegistry(ctx);
	const skipped: SkipReason[] = [];
	for (const ref of candidates) {
		const { provider, modelId } = parseExactModelRef(ref)!;
		const match = registry.find(provider, modelId);
		if (registry.scope && !registry.scope.includes(ref)) skipped.push("is not in this session's enabledModels / --models");
		else if (!match) skipped.push("is not in the model registry");
		else if (!registry.hasConfiguredAuth(match)) skipped.push("has no configured authentication");
		else if (!match.reasoning && needsReasoning(effort.thinking, effort.thinkingBias)) skipped.push("does not support reasoning");
		else return { model: ref, ...effort, pick: { ...pick, candidates, ...(skipped.length && { skipped }) } };
	}
	return { pick: { ...pick, candidates, skipped } };
}

export interface MainInput { project?: string; model?: string; role?: string; thinking?: string; duty?: string; topic?: TopicInput; label?: string; sender: string; pool?: string; fork?: string; adopt?: string; forward?: string }
export async function residentFacts(input: MainInput, stateDir: string, workspace: string, read: Reach["read"]) {
	const net = await read(), checkout = net.all.find(w => w.workspace_id === workspace)?.worktree?.checkout_path ?? process.cwd();
	return mainFacts({ ...input, stateDir, workspace, net, checkout });
}

/** Project and sender are resolved by the tower, not inferred from the request. No registry in older hosts: keep pi's default. */
export async function prepareMain(ctx: PickContext | undefined, input: MainInput, label: string, facts: () => Promise<MainFacts>, signal?: AbortSignal): Promise<{ launch: PickedLaunch; warning: string }> {
	if ("pick" in input) throw new Error("The tower records the main pick, not the tool caller");
	if ("thinkingBias" in input) throw new Error("thinkingBias belongs in a mainModel picker result, not the tool call");
	checkMainModel(ctx, input);
	const given = { launch: {}, warning: "" };
	if (input.role !== undefined || !ctx?.modelRegistry) return given;
	const { folder, sender, proposed, pick: saved } = await facts();
	if (saved) return { launch: recordedLaunch(saved, input.model), warning: "" };
	let picker;
	try { picker = mainModel.load(ctx, folder); }
	catch (error) {
		if (input.model === undefined) throw error;
		return { launch: {}, warning: `\nWarning: ${String(error).replace(/[\r\n\u2028\u2029]+/g, " ")}` };
	}
	if (input.model !== undefined) return given;
	const kind = input.duty === "standing" ? "standing" : "coordinator";
	const proposal = input.fork ? { ...proposed, ...input.topic } : input.topic ?? proposed;
	const topic = openTopicParts({ given: proposal, cwd: folder, label: input.label ?? label });
	const pick = await mainModel.choose(picker, { topic, kind, sender: { name: sender.name, kind: sender.kind } }, [kind], ctx, signal);
	const { result, by, ...audit } = pick;
	if (by !== "jev" && by !== "fallback") throw new Error(`Unexpected main picker source: ${by}`);
	return { launch: resolvePick(ctx, result, { by, ...audit }), warning: "" };
}
