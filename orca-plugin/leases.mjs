import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

const filename = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/;
const owned = stat => stat.uid === process.getuid?.();
const identity = row => typeof row?.handle === "string" && /^term_[\w-]+$/.test(row.handle) &&
	typeof row.worktreeId === "string" && row.worktreeId && typeof row.incarnationId === "string" && row.incarnationId.trim();

function read(path) {
	const before = lstatSync(path);
	if (!before.isFile()) return;
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || !owned(stat) || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > 262144) return;
		const record = JSON.parse(readFileSync(fd, "utf8"));
		if (record.version !== 1 || !Number.isSafeInteger(record.updatedAt) || !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
			!identity(record.parent) || !Array.isArray(record.children) || !record.children.length ||
			!record.children.every(c => identity(c) && c.worktreeId === record.parent.worktreeId)) return;
		return record;
	} finally { closeSync(fd); }
}

// Same profile and permissions as OrcaNetLinks. Read after the last asynchronous inventory call.
export function leases(root, now) {
	const records = [];
	try {
		const agent = realpathSync(root), state = join(agent, "straw-boss"), dir = join(state, "orca-net");
		for (const path of [state, dir]) {
			const stat = lstatSync(path);
			if (!stat.isDirectory() || !owned(stat) || (path === dir && (stat.mode & 0o777) !== 0o700)) return [];
		}
		for (const file of readdirSync(dir)) {
			if (!filename.test(file)) continue;
			try {
				const record = read(join(dir, file));
				if (record) records.push({ ...record, file });
			} catch { /* removed during enumeration or incomplete */ }
		}
	} catch { return []; }
	const at = now();
	return records.filter(r => at >= r.updatedAt && at - r.updatedAt <= 30000);
}
