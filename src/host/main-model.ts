import { sessionModelRegistry } from "@weihung1017/maestro/pi/subagents/model-registry";
import { definePicker, type PickContext, validateThinkingBias } from "pi-jev-picks";
import { checkThinking, type MainLaunch, type PickedLaunch, recordedLaunch } from "./main-launch.ts";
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
		if (!match.reasoning && (thinkingBias !== undefined || (thinking !== undefined && thinking !== "off"))) throw new Error(`${model} does not support reasoning: omit thinking or use off`);
		return;
	}
	const query = String(model).slice(0, 200).toLowerCase();
	const closest = refs.map(ref => ({ ref, score: distance(query, ref.toLowerCase()) }))
		.sort((a, b) => a.score - b.score).slice(0, 5).map(x => x.ref);
	throw new Error(`Expected an exact authenticated provider/model-id, got ${JSON.stringify(model).slice(0, 200)}. ${closest.length ? `Closest matches: ${closest.join(", ")}` : "No authenticated models are available."}`);
}

interface MainState { topic: ReturnType<typeof openTopicParts>; kind: "standing" | "coordinator"; sender: MainFacts["sender"] }
export const mainModel = definePicker<MainState, MainLaunch>({
	name: "mainModel",
	defaults: {
		instructions: "Choose the category whose description fits the new main agent's topic. Choose none when no category clearly fits.",
		classifier: ["typesafe/jev-latest", "openrouter/typesafe/jev-1.13"], minProbability: 0.5, timeoutMs: 6000, criteria: {}, fallback: {},
	},
	validate(value, ctx) {
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Give an object with model and optional thinking or thinkingBias, or {}");
		for (const key of Object.keys(value)) if (!["model", "thinking", "thinkingBias"].includes(key)) throw new Error(`Unknown field ${key}: use model, thinking or thinkingBias`);
		const result = value as MainLaunch;
		checkMainModel(ctx, result);
		return result.thinkingBias === undefined ? result : { ...result, thinkingBias: validateThinkingBias(result.thinkingBias) };
	},
});

export interface MainInput { model?: string; role?: string; thinking?: string; duty?: string; topic?: TopicInput; label?: string; sender: string; pool?: string; fork?: string; adopt?: string; forward?: string }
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
	return { launch: { ...result, pick: { by, ...audit } }, warning: "" };
}
