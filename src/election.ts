import { takeGrant } from "./rotategrant.ts";
import type { Channel, Kit } from "./state.ts";
import { trainInTab } from "./trainrole.ts";

/** Who is the tab's main: the owner of the tab channel records it, and decides the claims members send. */
export function createElection({ cfg, s, me, guiDir, tell }: Kit) {
	// Every election of this process runs on one path, one at a time (the claims membership relays, the guard's crown and clear): a decision never interleaves with another (rotate review round 2, F001).
	let chain: Promise<unknown> = Promise.resolve();
	const serial = <T>(fn: () => Promise<T> | T): Promise<T> => {
		const next = chain.then(fn, fn);
		chain = next.catch(() => undefined);
		return next;
	};
	// The owner records who is main. Promotion is first come, first served, and the main stays until it leaves: a later owner change never swaps it.
	const write = (channel: Channel, main?: string) => {
		if (channel.snapshot().owner?.sessionId !== me()) return;
		channel.commitState({ v: 1, ...(main ? { main } : {}), since: cfg.now() });
		if (channel === s.c) s.pinned = main;
	};
	// The owner decides a claim: a tab has one main, so a claim is dropped while a live main exists, unless the user forced it with /boss. A rotation's claim names the session it `succeeds` (rotatestart.ts) with
	// the nonce of its predecessor's grant for the tab (rotategrant.ts): verified and consumed, the predecessor, still listed for a moment, does not hold the tab against it; unverified, it is an ordinary claim
	// (rotate review F001, round 2 F006). Every await comes first; the owner and the incumbent are read after the last one, and the compare and the write follow with no await between.
	const claim = (channel: Channel, from: string, force: boolean, rotation?: { succeeds: string; nonce?: string; tab: string }) => serial(async () => {
		try {
			if (channel.snapshot().owner?.sessionId !== me()) return;
			// A tab with a train has no main to crown, whoever asks (docs/specs/2026-11-07-train-workers.md §3.3); a pane list that cannot be had is no reason to drop it.
			const train = channel === s.c && (s.isTrain || Boolean(await trainInTab(cfg.run, s.at.workspaceId, s.at.tabId).catch(() => undefined)));
			const live = new Set((await channel.listSessions()).map((x) => x.id));
			if (train || channel.snapshot().owner?.sessionId !== me()) return;
			const current = (channel === s.c ? s.pinned : undefined) ?? (channel.snapshot().state?.payload as { main?: string } | undefined)?.main;
			const succeeds = rotation && takeGrant(guiDir, { ...rotation, now: cfg.now() }) ? rotation.succeeds : undefined; // consumed whenever presented, whatever the claim's outcome
			if (!force && current && current !== from && live.has(current) && current !== succeeds) return;
			write(channel, from);
		} catch (error) {
			tell(`Straw Boss: ${(error as Error).message}`, "warning");
		}
	});
	return { pin: (channel: Channel, main?: string) => serial(() => write(channel, main)), claim };
}
export type Election = ReturnType<typeof createElection>;
