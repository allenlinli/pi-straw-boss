import { type ThinkingBias, validateThinkingBias } from "pi-jev-picks";

// The launch options cross run-tool, a fork's request and a dispatch's claim. No pi registry on the server.
export interface MainLaunch { model?: string; thinking?: string; thinkingBias?: ThinkingBias }
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** A topic keeps the original decision, including a fallback with no flags. Only a subsequent start says recorded. */
const skipReasons = ["is not in the model registry", "is not in this session's enabledModels / --models", "has no configured authentication", "does not support reasoning"] as const;
export type SkipReason = typeof skipReasons[number];
export interface PickSource {
	by: "jev" | "given" | "fallback"; key?: string; reason?: string; probability?: number; configRev?: string;
	candidates?: string[]; skipped?: SkipReason[];
}

export function isCandidateList(value: unknown): value is string[] {
	return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length && value.every(ref =>
		typeof ref === "string" && /^[^\s/,*?\x00-\x1f\x7f]+(?:\/[^\s/,*?\x00-\x1f\x7f]+)+$/.test(ref));
}
export interface MainPick extends MainLaunch, PickSource {}
export interface PickedLaunch extends MainLaunch { pick?: PickSource | { by: "recorded"; ignored?: string } }

export function recordedLaunch({ model, thinking, thinkingBias }: MainPick, given?: string): PickedLaunch {
	return { model, thinking, thinkingBias, pick: { by: "recorded", ...(given && given !== model && { ignored: given }) } };
}

const oneLine = (text: string) => text.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ");
export function modelLine(p: MainPick, recorded = false, given?: string): string {
	const ref = p.model ?? "pi default";
	const choice = (p.key ? `${p.key} → ` : "") + ref + (p.thinking ? ` · ${p.thinking}` : p.thinkingBias ? " · auto" : "");
	if (recorded) return oneLine(`model: ${choice} (recorded${given && given !== p.model ? `; given ${given} ignored` : ""})`);
	if (p.by === "given") return `model: ${ref} (given)`;
	const source = p.by === "jev" ? `Jev${p.probability === undefined ? "" : ` ${p.probability.toFixed(2)}`}`
		: !p.reason || p.reason === "No eligible criteria" ? "no categories" : p.reason;
	const skipped = p.skipped?.map((why, i) => `${p.candidates?.[i]} ${why}`).join(", ");
	return oneLine(`model: ${choice} (${source}${skipped ? `; skipped ${skipped}` : ""})`);
}

export function boardModel(p: MainPick): string {
	const level = p.thinking ?? (p.thinkingBias ? "auto" : undefined);
	return oneLine(`${p.model ?? "pi default"}${level ? `·${level}` : ""}${p.key ? ` (${p.key.slice(0, 40)})` : ""}`);
}

/** Disk and run-tool share the same shape. Never spread an unchecked record into a launch or discard a topic because its optional pick is bad. */
export function readMainPick(raw: unknown): MainPick | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
	const { by, model, thinking, thinkingBias, key, reason, probability, configRev, candidates, skipped } = raw as MainPick;
	if (by !== "jev" && by !== "given" && by !== "fallback") return;
	if (model !== undefined && (typeof model !== "string" || !/^[^\s/]+\/\S+$/.test(model))) return;
	if (!model && by === "given") return;
	try {
		checkThinking(model, thinking, thinkingBias);
		const list = isCandidateList(candidates) ? candidates : undefined;
		const reasons = list && Array.isArray(skipped) && skipped.length === (model ? list.indexOf(model) : list.length)
			&& skipped.every(why => skipReasons.includes(why)) ? skipped : undefined;
		return { by, ...(list && { candidates: list }), ...(reasons && { skipped: reasons }), ...(model && { model }), ...(thinking && { thinking }), ...(thinkingBias !== undefined && { thinkingBias: validateThinkingBias(thinkingBias) }),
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
