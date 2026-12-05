import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobThreads } from '../src/host/jobenv.ts';
import { HerdrSurfaceProvider } from '../src/host/herdr/herdr-surface-provider.ts';
import { scriptText } from '../src/host/herdr/terminal.ts';

test('thread count uses cores, memory and configured slots or threads', () => {
	assert.equal(jobThreads({}, 14, 48), 4);
	assert.equal(jobThreads({}, 14, 12), 14);
	assert.equal(jobThreads({ heavySlots: 2 }, 14, 48), 7);
	assert.equal(jobThreads({ jobThreads: 0 }, 14, 48), 0);
});

test('bash scripts default each variable; only workers renice, never on Windows', () => {
	for (const platform of ['darwin', 'win32'] as const) for (const kind of ['worker', 'scout', 'planner', 'reviewer', 'visual-tester']) {
		const host = new HerdrSurfaceProvider({ paneConfig: {} as never, platform, workerNice: () => 10, jobThreads: () => 7 });
		const command = `PI_SUBAGENT_AGENT='${kind}' pi`;
		const text = scriptText(command, { before: host.launchLines(command) });
		assert.equal(text.includes('renice'), kind === 'worker' && platform !== 'win32');
		for (const name of 'SB_JOB_THREADS VITEST_MAX_THREADS VITEST_MAX_FORKS VITEST_MAX_WORKERS PYTEST_XDIST_AUTO_NUM_WORKERS DOTNET_PROCESSOR_COUNT GOMAXPROCS CARGO_BUILD_JOBS CMAKE_BUILD_PARALLEL_LEVEL MAKEFLAGS RAYON_NUM_THREADS OMP_NUM_THREADS UV_THREADPOOL_SIZE'.split(' ')) {
			assert.ok(text.includes(`: "\${${name}:=${name === 'MAKEFLAGS' ? '-j7' : name === 'UV_THREADPOOL_SIZE' ? 4 : 7}}"; export ${name}`), name);
		}
		assert.equal(host.launchLines('pi'), undefined);
	}
	const off = new HerdrSurfaceProvider({ paneConfig: {} as never, jobThreads: () => 0 });
	assert.equal(off.launchLines("PI_SUBAGENT_AGENT='scout' pi"), undefined);
});
