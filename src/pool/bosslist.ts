import { takeBossNotices } from "./bossreceipts.ts";
import { promotionDue } from "./promotion-facts.ts";
import { isItemId, poolDir, poolEnabled, type poolKey, readItems, storeOf } from "./store.ts";
import { poolStatus, statusText } from "./viewstatus.ts";

function unbound(project: string): boolean {
	try {
		const info = storeOf(project, 0).info();
		return !!info && !info.binding;
	} catch { return false; } // Unknown binding: keep the list readable and leave the reminder pending.
}

/** Only an explicit /boss pool listing takes receipts. Render every row before marking any reminder. */
export function bossList(stateDir: string, { project, key }: ReturnType<typeof poolKey>, now: number): string {
	const items = readItems(stateDir, key), status = poolStatus();
	if (!items.length) return `The pool of ${project} is empty.`;
	const lines = [`The pool of ${project}:`];
	for (const it of items) {
		const claim = it.claim ? ` (claim ${it.claim.n} by ${it.claim.by.slice(0, 12)})` : "";
		lines.push(`${it.id} ${statusText(status(it), now, claim)}${it.kind === "standing" ? " standing" : ""} «${it.task.subject}» ${it.task.points ?? 1} pt`);
	}
	const due = items.filter(it => it.project === project && it.posted.by === "boss" && isItemId(it.id) && promotionDue(it, now, false) === "unbound");
	if (due.length && poolEnabled(stateDir) && unbound(project)) {
		for (const id of takeBossNotices(poolDir(stateDir, key), due.map(it => it.id))) {
			lines.push(`${id} has been in the queue for at least 24 hours. No tracker binding: finish, drop, or keep it.`);
		}
	}
	return lines.join("\n");
}
