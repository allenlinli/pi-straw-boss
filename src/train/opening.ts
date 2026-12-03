import { manifestBlocks } from "./accept.ts";
import { slipFacts } from "./cars.ts";

/**
 * What the server reads from the manifest text the tower opens a train on: the base its header names and the heads of its cars. A car is a slip block of the manifest as the train and the integrator's manifest call read it
 * (`manifestBlocks`: a block starts at the start of a line, `car: <app>` with tickets, branch and a 40-hex head, one field a line or in one line), whole and within the bound of a car; a `head:` anywhere else (the brief, a slip quoted inside
 * a line, a slip's review text) names no car (F003). There is no other form. The opener keeps these with a train's open (train/takeback.ts), so a reopen of the code is the same manifest when it reads the same.
 */
export function openingFacts(request: string): { base?: string; heads: string[] } {
	const head = request.split(/\r?\n(?=\s*(?:car:|app:[^|\n]*\|\s*(?:car|tickets):))/i)[0] ?? request;
	const base = /(?:^|\n)[ \t>*-]*["']?base["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9][A-Za-z0-9._/-]{0,199})/i.exec(head)?.[1];
	const heads = manifestBlocks(request).blocks.flatMap((block) => ((slip) => (slip && !slip.over && !slip.problems?.length ? [slip.head] : []))(slipFacts(block)));
	return { ...(base ? { base } : {}), heads: [...new Set(heads)].slice(0, 64) };
}
