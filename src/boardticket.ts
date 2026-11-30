/** Only the display id, never the tracker's record. Omit the field entirely on old or unbound items. */
export function ticketField(raw: unknown): { ticket?: string } {
	if (typeof raw !== "string") return {};
	const id = raw.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
	return id && !/[^A-Za-z0-9_#./-]/u.test(id) ? { ticket: id.slice(0, 40) } : {};
}
