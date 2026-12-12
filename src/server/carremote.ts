import { hostname } from "node:os";

// Accepted Git transports for car proof. A checkout must not point the server at a local repository or invoke another transport.
const HOST = "(?<host>[A-Za-z0-9][A-Za-z0-9.-]*)", USER = "(?:[^\\s/@:-][^\\s/@:]*@)?";
const URL_OK = [new RegExp(`^https://${USER}${HOST}(?::\\d{1,5})?(?:/[^\\s]*)?$`, "i"), new RegExp(`^ssh://${USER}${HOST}(?::\\d{1,5})?(?:/[^\\s]*)?$`, "i"), new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]*@${HOST}:[^\\s-][^\\s]*$`)];

/** Refuse this computer's names, loopback addresses, and ambiguous numeric host spellings. */
function localHost(host: string): boolean {
	const h = host.toLowerCase().replace(/\.+$/, "");
	if (h === "localhost" || h.endsWith(".localhost") || h === "localhost.localdomain") return true;
	const labels = h.split(".");
	if (labels.every((l) => /^(?:0x[0-9a-f]+|[0-9]+)$/.test(l))) {
		const quad = labels.length === 4 && labels.every((l) => /^(?:0|[1-9][0-9]{0,2})$/.test(l) && Number(l) <= 255);
		return !quad || labels[0] === "127" || labels[0] === "0";
	}
	const mine = hostname().toLowerCase().replace(/\.+$/, ""), short = mine.split(".")[0]!;
	return [mine, short, `${short}.local`, `${mine}.local`].includes(h);
}

export const safeUrl = (url: string): string | undefined => {
	if (url.length > 500 || url.startsWith("-") || /\/\/[^/@]*@-/.test(url)) return undefined;
	for (const re of URL_OK) {
		const host = re.exec(url)?.groups?.host;
		if (host !== undefined) return localHost(host) ? undefined : url;
	}
	return undefined;
};

/** Only the host: no userinfo, port or path in an unchecked-receipt notice. */
export const hostOf = (url: string): string | undefined => {
	for (const re of URL_OK) { const host = re.exec(url)?.groups?.host; if (host !== undefined) return host.toLowerCase(); }
	return undefined;
};
