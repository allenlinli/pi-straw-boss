export const title = "One workspace queue snapshot";
export function state(v) {
	if (v.lost) return "An unresolved row was lost";
	if (v.offered) return "A selected row was offered";
	if (v.changed) return v.phase === "preview" ? "Snapshot invalidated" : "Changed work moved";
	const label = {
		preview: "Preview", moving: `Holding the selection, ${v.moved.length} archived`, held: "Quarantined",
		restoring: `Restoring, ${v.review.length} parked`, review: "Awaiting review",
	}[v.phase];
	return label + (v.fresh ? " with a later arrival" : "");
}
export const step = action => ({ Change: "a selected row changes", Append: "another event arrives", Begin: "confirm the snapshot", Move: "archive an original", Finish: "seal the archive", Restore: "request review", Park: "write a parked copy", Publish: "show both for review", Restart: "restart after interruption", Pressure: "age or capacity limit" })[action];
