type JoinedRole = "main" | "member" | "train";

/** A role in the displayed roster says nothing about control of the session. */
export function joinedRole(role: string | undefined): JoinedRole | undefined {
	return role === "main" || role === "member" || role === "train" ? role : undefined;
}

interface Joined {
	readonly role: JoinedRole;
	readonly tab: { readonly id: string; readonly label: string } | undefined;
}

/** The caller selects sessions with tabs or lets a missing tab fail the reading.
 * Keep object key order and the first label, even when a later main moves ahead. */
export function tabsOf<T extends Joined>(joined: readonly T[]) {
	return Object.values(Object.groupBy(joined, entry => entry.tab!.id)).map(group => ({
		tab: group![0]!.tab!,
		members: group!.toSorted((a, b) => Number(b.role === "main") - Number(a.role === "main")),
	}));
}
