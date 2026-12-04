import { checkSlip, parseSlip, slipBlocks, slipLines } from "./accept.ts";
import { readAppIntegration } from "./appsconfig.ts";
import { coordinatorWord, slipFacts } from "./cars.ts";
import { declarationRefusal } from "./risk.ts";

// The check of a car slip in code (todo #256 moved it here from server/towerdirect.ts): the door runs it before it forwards a slip, and a restart of the sb server runs it again before it takes a received car back (server/carrehydrate.ts).

/**
 * The checks the tower might have made by eye, in code, before anything is forwarded: how each slip parses (`checkSlip` with the app's `integration.accept`), its `risk:` line when the app is budgeted or the slip carries one, and its
 * `coordinator` against the sender the broker named. An apps.json that cannot answer is no refusal of the slip: `unread`, and the call goes to the tower.
 */
export function slipRefusals(body: string, sender: string, dir: string): string[] | { unread: string } {
	const out: string[] = [];
	for (const block of slipBlocks(slipLines(body)).blocks) {
		const facts = slipFacts(block);
		if (!facts) continue;
		const app = readAppIntegration(dir, facts.app);
		if (!app.ok) return { unread: app.refusal };
		out.push(...checkSlip(block, { appAccept: app.accept }));
		const risk = parseSlip(block).fields.risk;
		if (app.sizing?.budget !== undefined || risk !== undefined) {
			const bad = declarationRefusal(risk ?? "", facts.head);
			if (bad) out.push(bad);
		}
		if (facts.coordinator !== undefined && facts.coordinator !== sender) out.push(coordinatorWord(facts.tickets[0] ?? facts.app, facts.coordinator, sender));
	}
	return [...new Set(out)];
}
