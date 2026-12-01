export const cut = (text: string, max: number) => (Array.from(text).length > max ? `${Array.from(text).slice(0, max - 1).join("").trimEnd()}…` : text);
export const iso = (ms: number) => new Date(ms).toISOString();
export const SUBJECT_MAX = 200;
export const phrase = (value: unknown, max = SUBJECT_MAX) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
