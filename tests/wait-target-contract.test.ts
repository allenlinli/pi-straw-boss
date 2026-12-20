import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { recordPath, rolesDir, type RoleRecord } from '../src/roles.ts';
import { slotOf } from '../src/server/record.ts';
import { waitMains, waitTargets, type WaitMain } from '../src/server/waittarget.ts';

test('wait mains join by exact pane ID and take workspace, tab, role and duty from that pane', () => {
	const reported = { status: 'current', workspace: { id: 'ws', label: 'ws' }, tab: { id: 'tab', label: 'watch' } };
	const watch = { pane_id: 'p1', workspace_id: 'ws', tab_id: 'tab', label: 'watch', tokens: { sb_role: 'main', sb_duty: 'standing' } };
	const mains = waitMains('ws', {
		sessions: [
			{ id: 'unplaced', name: 'watch', herdrLocation: reported },
			{ id: 'near', name: 'watch', herdrLocation: { ...reported, paneId: 'P1' } },
			{ id: 'elsewhere', herdrLocation: { ...reported, paneId: 'p2' } },
			{ id: 'member', herdrLocation: { ...reported, paneId: 'p3' } },
			{ id: 'live', name: 'watch', herdrLocation: { status: 'unknown', paneId: 'p1' } },
			{ id: 'other', herdrLocation: { ...reported, paneId: 'p4' } },
		],
		ps: [
			{ ...watch, pane_id: 'p2', workspace_id: 'WS' },
			{ ...watch, pane_id: 'p3', tokens: { sb_role: 'member', sb_duty: 'standing' } },
			{ ...watch, pane_id: 'p4', tab_id: 'another', tokens: { sb_role: 'main', sb_opened_by: 'link:peer' } },
			{ ...watch, agent_session: { value: 'near' }, terminal_id: 'P1' },
		],
	});
	assert.deepEqual(mains, [
		{ id: 'live', name: 'watch', standing: true, pane: 'p1', tab: 'tab', opener: undefined, board: undefined },
		{ id: 'other', name: 'other', standing: false, pane: 'p4', tab: 'another', opener: 'link:peer', board: undefined },
	]);
});

const peer = { team: 'team', device: 'peer' };
const next: WaitMain = { id: 'next', name: 'watch', standing: false, pane: 'p', tab: 't' };

function targets(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), 'wait-target-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const slot = slotOf(join(dir, 'state'), { HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'agent') });
	const file = join(dir, 'session_old.jsonl');
	mkdirSync(rolesDir(slot.stateDir), { recursive: true });
	writeFileSync(recordPath(slot.stateDir, file), JSON.stringify({
		file, role: 'main', workspace: 'ws', pane: 'previous', tab: 'before', at: 1,
		handedOver: { at: 2, to: 'next', pane: 'p', tab: 't' },
	} satisfies RoleRecord));
	const unused = (): never => assert.fail('target lookup unexpectedly used a delivery dependency');
	return waitTargets({
		slot, now: () => 3, stillMember: (team, device) => team === peer.team && device === peer.device,
		log: unused, locale: unused, net: unused, post: unused, send: unused, caps: unused,
		deviceId: unused, selfLabel: unused, workspaces: unused,
	});
}

test('a saved recipient needs one exact session ID, not a display name or case variant', async t => {
	const { resolve } = await targets(t);
	const lookalike = { ...next, id: 'NEXT', name: 'next', pane: 'other' };
	assert.equal(resolve('ws', peer, 'next', [lookalike]), null);
	assert.deepEqual(resolve('ws', peer, 'next', [lookalike, next]), next);
	assert.equal(resolve('ws', peer, 'next', [next, { ...next, pane: 'other' }]), undefined);
});

test('an absent successor differs from a handover whose pane, tab or membership cannot be verified', async t => {
	const { resolve } = await targets(t);
	const old = { ...next, id: 'old', pane: 'previous', tab: 'before' };
	assert.deepEqual(resolve('ws', peer, 'old', [old, next]), next);
	assert.equal(resolve('ws', peer, 'old', [old]), null);
	assert.equal(resolve('ws', peer, 'old', [old, { ...next, pane: 'P' }]), undefined);
	assert.equal(resolve('ws', peer, 'old', [old, { ...next, tab: 'T' }]), undefined);
	assert.equal(resolve('ws', { ...peer, team: 'other' }, 'old', [old]), undefined);
});
