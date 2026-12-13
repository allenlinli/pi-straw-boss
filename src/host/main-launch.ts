import type { ThinkingBias } from "pi-jev-picks";

// The launch options cross run-tool, a fork's request and a dispatch's claim. No pi registry on the server.
export interface MainLaunch { model?: string; thinking?: string; thinkingBias?: ThinkingBias }
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function checkThinking(model: unknown, thinking: unknown, bias?: unknown): void {
	if (thinking === undefined && bias === undefined) return;
	if (!model) throw new Error("thinking requires a model");
	if (thinking !== undefined && (typeof thinking !== "string" || !levels.includes(thinking))) throw new Error(`thinking must be one of ${levels.join(", ")}`);
	if (thinking !== undefined && bias !== undefined) throw new Error("Give fixed thinking or automatic thinkingBias, not both");
}

export function mainFlags({ model, thinking, thinkingBias }: MainLaunch): string[] {
	checkThinking(model, thinking, thinkingBias);
	const flags = model ? ["--model", model] : [];
	if (thinking) flags.push("--thinking", thinking, "--jev-thinking", "off");
	else if (thinkingBias) flags.push("--jev-thinking", JSON.stringify(thinkingBias));
	return flags;
}
