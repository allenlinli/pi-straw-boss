import { type ThinkingBias, validateThinkingBias } from "pi-jev-picks";

// The launch options cross run-tool, a fork's request and a dispatch's claim. No pi registry on the server.
export interface MainLaunch { model?: string; thinking?: string; thinkingBias?: ThinkingBias }
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** A topic keeps the original decision, including a fallback with no flags. Only a subsequent start says recorded. */
export interface PickSource { by: "jev" | "given" | "fallback"; key?: string; reason?: string; probability?: number; configRev?: string }
export interface MainPick extends MainLaunch, PickSource {}
export interface PickedLaunch extends MainLaunch { pick?: PickSource | { by: "recorded" } }

export function recordedLaunch({ model, thinking, thinkingBias }: MainPick): PickedLaunch {
	return { model, thinking, thinkingBias, pick: { by: "recorded" } };
}

/** Disk and run-tool share the same shape. Never spread an unchecked record into a launch or discard a topic because its optional pick is bad. */
export function readMainPick(raw: unknown): MainPick | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
	const { by, model, thinking, thinkingBias, key, reason, probability, configRev } = raw as MainPick;
	if (by !== "jev" && by !== "given" && by !== "fallback") return;
	if (model !== undefined && (typeof model !== "string" || !/^[^\s/]+\/\S+$/.test(model))) return;
	if (!model && by === "given") return;
	try {
		checkThinking(model, thinking, thinkingBias);
		return { by, ...(model && { model }), ...(thinking && { thinking }), ...(thinkingBias !== undefined && { thinkingBias: validateThinkingBias(thinkingBias) }),
			...(typeof key === "string" && { key }), ...(typeof reason === "string" && { reason }), ...(typeof probability === "number" && { probability }), ...(typeof configRev === "string" && { configRev }) };
	} catch { return; }
}

export function launchPick({ model, thinking, thinkingBias, pick }: PickedLaunch): MainPick {
	const result = readMainPick({ ...pick, by: pick?.by ?? (model ? "given" : "fallback"), model, thinking, thinkingBias });
	if (!result) throw new Error("No valid main pick for this launch");
	return result;
}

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
