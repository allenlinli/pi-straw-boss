export const cut = (text: string, max: number) => (Array.from(text).length > max ? `${Array.from(text).slice(0, max - 1).join("").trimEnd()}…` : text);
export const iso = (ms: number) => new Date(ms).toISOString();
export const SUBJECT_MAX = 200;
export function phrase(value: unknown, max = SUBJECT_MAX, budget: "utf16" | "codePoints" = "utf16"): string {
	if (typeof value !== "string") return "";
	const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
	if (budget === "codePoints") return Array.from(text).slice(0, max).join("");
	const kept = text.slice(0, max);
	return /[\uD800-\uDBFF]$/.test(kept) && /^[\uDC00-\uDFFF]/.test(text.slice(kept.length, kept.length + 1)) ? kept.slice(0, -1) : kept;
}
