import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appLinkPaths, carRepos, enclosingAppsDir, gitmodulesPaths, gitRoot, projectAppsDir, readApps } from '../train/appsconfig.ts';
import { classify, type Candidate, type Clash, type Finding, type Identity } from '../train/clash.ts';
import { isObject, SHA_RE } from '../train/spec.ts';
import type { BookDeps } from './carcontext.ts';

type Subject = Identity & { app: string; head: string };
type Run = (dir: string, args: string[], env?: Record<string,string>) => Promise<string>;
const time = (): Finding => ({ kind: 'unknown', note: 'time' });

/** Merge in a disposable bare repository: no checkout-local merge drivers or filters and no new objects in the caller's checkout. */
async function textual(run: Run, dir: string, x: Subject, y: Candidate, paths: string[], note?: string): Promise<Finding | undefined> {
	const objects = await run(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
	const scratch = await mkdtemp(join(tmpdir(), 'sb-clash-'));
	try {
		await run(scratch, ['init', '--bare', '--template=', '-q', '.']);
		try {
			await run(scratch, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', y.head, x.head], { GIT_ALTERNATE_OBJECT_DIRECTORIES: objects });
		} catch (e) {
			const error = e as { code?: number; stdout?: string };
			if (error.code === 1 && error.stdout) {
				const conflicts = error.stdout.split('\0').slice(1).filter(Boolean);
				if (conflicts.length) return classify(x, y, { conflicts, note });
			}
			if (error.code === 129) return { kind: 'files', paths: paths.slice(0,10), note: 'textual check skipped (git 2.38 required)' };
			throw e;
		}
		return classify(x, y, { paths, note });
	} finally { await rm(scratch, { recursive: true, force: true }); }
}

/** A receipt may omit advice when even its checkout or queue cannot be read. No mandatory receipt check goes inside this boundary. */
export async function receiptAdvice(query: () => Promise<Clash | undefined>): Promise<Clash | undefined> {
	try { return await query(); } catch { return undefined; }
}

export async function compareCars(cwd: string, x: Subject, queue: Candidate[], git: BookDeps['git'], now = Date.now, budget = 20_000): Promise<Clash> {
	const at = now(), result: Clash = { at: new Date(at).toISOString(), count: 0, pairs: [] };
	if (!queue.length) return result;
	const root = projectAppsDir(cwd) ?? enclosingAppsDir(cwd) ?? gitRoot(cwd), apps = readApps(root);
	const repos = new Map<string,string[]>(), modules = gitmodulesPaths(gitRoot(root));
	function dirs(app: string) {
		if (!repos.has(app)) {
			const link = appLinkPaths(root, app).paths.find(p => modules.includes(p));
			repos.set(app, carRepos(root, app, link ? join(gitRoot(root),link) : gitRoot(root)));
		}
		return repos.get(app)!;
	}
	const run: Run = (dir, args, env) => {
		const left = at + budget - now();
		if (left <= 0) throw Error('time');
		return git(dir,args,{ GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_GRAFT_FILE: '/dev/null', ...env },Math.min(left,10_000));
	};
	async function check(dir: string, y: Candidate): Promise<Finding | undefined> {
		const identity = classify(x,y,{});
		if (identity) return identity;
		if (!SHA_RE.test(x.head) || !SHA_RE.test(y.head)) return { kind: 'unknown', note: 'invalid head' };
		let fallback: string | undefined, note: string | undefined;
		async function paths(c: Subject) {
			const config = apps.ok && apps.apps.find(a => a.name === c.app)?.integration;
			const base = isObject(config) && typeof config.base === 'string' ? config.base : undefined;
			let mb: string | undefined;
			if (base && /^[\w./-]+$/.test(base)) {
				for (const ref of [`refs/remotes/origin/${base}`, `refs/heads/${base}`]) {
					try { mb = await run(dir,['merge-base',c.head,ref]); break; } catch (e) { if ((e as {killed?:boolean}).killed) throw e; }
				}
			}
			if (!mb) {
				result.baseUnread = true; note = 'base was not read';
				mb = fallback ??= await run(dir,['merge-base',x.head,y.head]);
			}
			if (!SHA_RE.test(mb)) throw Error('missing merge base');
			return (await run(dir,['diff','--name-only','-z','--no-ext-diff','--no-textconv','--no-renames',`${mb}..${c.head}`,'--'])).split('\0').filter(Boolean);
		}
		const a = await paths(x), b = await paths(y);
		if (Math.max(a.length,b.length) > 5000) return { kind: 'files', note: 'large' };
		const set = new Set(b), overlap = a.filter(p => set.has(p));
		return overlap.length ? textual(run,dir,x,y,overlap,note) : undefined;
	}
	for (const y of queue) {
		if (x.app === y.app && x.head === y.head) continue;
		const dir = dirs(x.app).find(d => dirs(y.app).includes(d));
		if (!dir) continue;
		let finding: Finding | undefined;
		try { finding = ++result.count > 24 || now() >= at + budget ? time() : await check(dir,y); }
		catch (e) {
			const err = e as {code?:string; killed?:boolean};
			finding = err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? { kind: 'files', note: 'large' } : err.killed || now() >= at + budget ? time() : { kind: 'unknown', note: 'git could not compare commits' };
		}
		if (finding) result.pairs.push({...y,...finding});
	}
	return result;
}
