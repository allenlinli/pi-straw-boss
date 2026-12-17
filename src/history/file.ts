import { constants } from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";

/** The ledger persists only these identifiers. The slot and the decision to read belong to the server. */
export interface EventBinding { workspace: string; run: string; session: string }
export interface EventReader {
	/** The path the tower can show now, or none. */
	(): string | undefined;
	binding: EventBinding;
	/** With an fd, verify that very descriptor, not a second open of the same name. */
	check(fd?: number): { file: string; size: number } | undefined;
}

/** A managed reader must never reuse an unguarded index (or the other way round). */
export const readerKey = (file: string, guard?: EventReader) => guard ? `${file}\0${JSON.stringify([guard.binding.workspace, guard.binding.run, guard.binding.session])}` : file;

export function checkFile(file: string, guard?: EventReader, fd?: number) {
	if (guard && guard.check(fd)?.file !== file) throw new Error("The tower session is no longer readable");
}

/** Refuse a link at the last step, including on a reopen between the index and an entry read. */
export async function openSession(file: string, guard?: EventReader): Promise<FileHandle> {
	const nofollow = constants.O_NOFOLLOW ?? 0;
	if (!nofollow && (await lstat(file)).isSymbolicLink()) throw Object.assign(new Error(`ELOOP: ${file} is a symbolic link`), { code: "ELOOP" });
	const fh = await open(file, constants.O_RDONLY | nofollow | (constants.O_NONBLOCK ?? 0));
	try {
		checkFile(file, guard, fh.fd);
		return fh;
	} catch (cause) {
		await fh.close();
		throw cause;
	}
}

/** A run can be revoked or sealed while a read is in flight. Do not feed those bytes to the index or to a caller. */
export async function readSession(fh: FileHandle, file: string, guard: EventReader | undefined, off: number, len: number) {
	checkFile(file, guard, fh.fd);
	const buf = Buffer.allocUnsafe(len), { bytesRead } = await fh.read(buf, 0, len, off);
	checkFile(file, guard, fh.fd);
	return buf.subarray(0, bytesRead);
}
