// The runners' look (server/jobrun.ts, server/evidencerun.ts): passes run one after another; a call while one runs gets the next, which starts after it (so a caller's look sees its own change), and calls
// made before that next one starts share it. A pass that fails is reported and the chain goes on.

export function serial(pass: () => Promise<void>, failed: (error: Error) => void): () => Promise<void> {
	let chain: Promise<void> = Promise.resolve(), next: Promise<void> | undefined;
	return () => (next ??= chain = chain.then(() => { next = undefined; return pass(); }).catch(failed));
}
