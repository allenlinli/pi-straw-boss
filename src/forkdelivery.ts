import { clean } from "./board.ts";
import { advanceFork, type Fork, forksDir, readFork } from "./fork.ts";
import { ledgerList } from "./forkimport.ts";
import type { ForkDeps } from "./forkmain.ts";
import { checkTombs, claimHeld, forkClaim, forkPresence, originalMove, sameClaim, sameFork } from "./forkproof.ts";
import { forkRequest, statusCall, stalled } from "./forktext.ts";
import type { Kit } from "./state.ts";
import { readTopic, topicsDir } from "./topic.ts";

type Reason = NonNullable<Fork["lastAsk"]>["reason"];
const answer = (f: Fork, status: string, text: string) => ({ text, details: { ...f, status } });
const held = (f: Fork) => `The todos are held in ${f.movePath}; do not work them here.`;
const done = (f: Fork) => answer(f, "imported", `Fork ${f.id.slice(0, 8)} is done: main ${f.id} holds the todos as ${f.imported!.ids.map(m => `#${m.to}`).join(", ")}. Imported: ${f.imported!.ids.map(m => `#${m.from}→#${m.to}`).join(", ")}.`);

/** A broker receipt says nothing about consumption. Only the opener and the destination advance opened and imported. */
export function forkDelivery({ guiDir, me, cfg, s }: Kit, d: ForkDeps) {
	const dir = forksDir(guiDir);
	function own(id: string) {
		const f = readFork(dir, id);
		if (!f) throw new Error("No such fork. Use the full session id from the original boss_fork result");
		if (f.source.id !== me()) throw new Error(`Fork ${id.slice(0, 8)} belongs to main ${f.source.id}; only its current source can check or retry it`);
		if (!Number.isSafeInteger(f.asks) || f.asks < 0 || (f.step === "imported") !== !!f.imported) throw new Error("The fork record is ambiguous; check the original move first");
		return f;
	}
	const ambiguous = (f: Fork, why: string) => answer(f, "ambiguous", `Fork ${f.id}: ambiguous (${why}). Nothing sent. Check the original session and pane with the tower. ${held(f)}`);
	async function ask(f: Fork, reason: Reason) {
		const pending = await forkClaim(), lastAsk = { at: cfg.now(), by: me(), reason }, asks = f.asks + 1;
		// Short synchronous compare-and-set. A delayed opener may still take either request; it claims the same reserved id.
		const claimed = !claimHeld(f.opening) && advanceFork(dir, f.id, f.step, { asks, lastAsk: { ...lastAsk, pending } }, now =>
			now.source.id === me() && now.asks === f.asks && sameClaim(f.opening, now.opening) && sameFork(f, now));
		if (!claimed) return { fork: own(f.id), skipped: true };
		let refusal: string | undefined;
		try {
			const source = readTopic(topicsDir(guiDir), me());
			await d.callTower(forkRequest(claimed, source?.by === "tower" ? source : undefined), undefined, true, "fork", { fork: f.id });
		} catch (error) { refusal = clean((error as Error).message, 200) || "delivery failed"; }
		advanceFork(dir, f.id, refusal ? f.step : "asked", { lastAsk }, now => now.asks === asks && now.lastAsk?.by === lastAsk.by);
		return { fork: own(f.id), refusal };
	}
	async function initial(f: Fork) {
		const { fork, refusal } = await ask(f, "absent");
		if (fork.opened || fork.imported) return { fork, text: (await inspect(f.id)).text };
		const text = refusal ? `delivery unconfirmed (${refusal})` : "asked the tower to open its main; opening and import are unconfirmed";
		return { fork, text: `${text}. Check without resending: ${statusCall(fork)}` };
	}

	/** A lookup never calls restore, writes a handoff or asks the tower. An explicit retry names the counter that lookup showed. */
	async function inspect(id: string, retry?: number | "pickup", lost = false): Promise<ReturnType<typeof answer>> {
		let f = own(id);
		if (f.imported) return done(f);
		if (f.step === "reserved") return answer(f, "reserved", `Fork ${id}: move unconfirmed. Check the original ledger and use the same todo ids to recover a committed move.`);
		const net = await d.read().catch(() => undefined);
		f = own(id); // an opener, handover, or import may have won the wait
		if (f.imported) return done(f);
		if (!net) return ambiguous(f, "could not check live sessions and panes");
		if (claimHeld(f.opening)) return ambiguous(f, "tower open in progress");
		const { live, conflict } = forkPresence(guiDir, f, net.sessions, net.ps);
		if (conflict) return ambiguous(f, conflict);
		if (f.opened && live) return answer(f, "opened", `Fork ${id}: opened in ${f.opened.tab}, pane ${f.opened.pane}; import pending. The destination imports the original move. Do not resend.`);
		try {
			checkTombs(f, ledgerList(s.branch())?.tasks ?? []);
			originalMove(f);
		} catch (error) {
			if (retry !== undefined) throw error;
			return ambiguous(f, (error as Error).message);
		}
		const reason = f.opened ? "gone" : live ? "joined" : "absent";
		const after = f.lastAsk, due = stalled(f, cfg.now()), pending = claimHeld(after?.pending);
		// A distinct recovery fact (a new owner, a joined but unsent main, a dead opened main) still permits one legacy pickup.
		const changed = !f.asks || (after?.by ?? f.origin ?? f.source.id) !== me() || (reason !== "absent" && after?.reason !== reason);
		const canRetry = !pending && (changed || due);
		const age = Math.max(0, Math.floor((cfg.now() - (after?.at ?? f.at)) / 60_000));
		const state = reason === "gone" ? "opened, session gone; import pending" : live ? "session joined, handoff unconfirmed" : "opening and import unconfirmed";
		const next = canRetry ? `Only after recovery, retry once: ${statusCall(f, f.asks)}` : `Check again without resending: ${statusCall(f)}`;
		const view = answer(f, due ? "stalled" : "unconfirmed", `${retry === "pickup" ? "Picked up fork" : "Fork"} ${id}: ${due ? "stalled; " : ""}${state}. ${f.asks} ${f.asks === 1 ? "request" : "requests"}, ${age} min since ${after ? "last attempt" : "reservation"}. ${held(f)} ${next}`);
		if (!canRetry || !(retry === f.asks || (retry === "pickup" && changed))) return view;
		const { fork, refusal, skipped } = await ask(f, reason);
		if (fork.imported) return done(fork);
		if (skipped || fork.opened?.at !== f.opened?.at) return inspect(id);
		d.refresh();
		const what = lost ? "its move committed and its result was lost" : f.opened ? "its main is not live" : "the tower has not opened its main yet";
		return answer(fork, "unconfirmed", `Picked up fork ${id.slice(0, 8)}: ${what}; ${refusal ? `delivery failed (${refusal})` : "asked the tower again"}. Delivery unconfirmed. ${held(fork)} Check: ${statusCall(fork)}`);
	}
	return { initial, inspect };
}
