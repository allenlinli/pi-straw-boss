type ReadWaits = (device?: string, wait?: string) => Promise<unknown[] | undefined>;

/** An older server ignores `device` in waits-read. Never display its unfiltered answer on a device read. */
export const boardWaits = (ask: (op: Record<string, unknown>) => Promise<Record<string, unknown>>, teams?: readonly string[]): ReadWaits => async (device, wait) => {
	const result = await ask({ op: "waits-read", ...(wait ? { wait } : {}), ...(teams ? { teams } : {}), ...(device !== undefined ? { device } : {}) }).catch(() => undefined);
	if (device !== undefined && typeof result?.filteredDevice !== "string") return undefined;
	return Array.isArray(result?.waits) ? result.waits : undefined;
};

/** Only the requested wait (including a retained closing report), or all open waits in scope. */
export async function waitSection(o: { device?: string; wait?: string; waits?: ReadWaits }, several: boolean) {
	const id = o.wait?.trim().toUpperCase();
	const all = several ? [] : await o.waits?.(o.device, id) ?? [];
	const waits = id ? all.filter(w => (w as { id?: unknown }).id === id) : all;
	return { waits, ...(id && !waits.length ? { missing: `${id} is not an open wait of yours: board_read {only: "waits"} lists them` } : {}) };
}
