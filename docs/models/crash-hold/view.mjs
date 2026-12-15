export const title = "One tower recovers";
export const state = v => {
	if (v.chosen.includes(3)) return "New arrival included in the old snapshot";
	if (v.offered.some(n => n !== 3)) return "Old event offered";
	if (v.phase === "checking") return v.verified ? "Old run ended" : "Checking the old run";
	if (v.phase === "moving") return ["Snapshot fixed", "One original moved", "Both originals moved"][v.saved.length];
	return "Ready for new events";
};
export const step = action => ({ Exit: "confirm exit", Fence: "save exact list", Move: "move one original", Finish: "seal for review" })[action] ?? action;
