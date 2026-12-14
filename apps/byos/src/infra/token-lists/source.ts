import { z } from "zod";

const REPOSITORY = "https://api.github.com/repos/cowprotocol/token-lists";
const RAW = "https://raw.githubusercontent.com/cowprotocol/token-lists";
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export const revisionSchema = z.string().regex(/^[a-f0-9]{40}$/);

export interface DownloadedTokenList {
	revision: string;
	addresses: string[];
	sourceFiles: string[];
}
export type DownloadTokenList = (
	chainId: number,
	currentRevision?: string,
) => Promise<DownloadedTokenList | null>;

/** Metadata and images are not evidence of token-list membership. */
export function isTokenListPath(path: string): boolean {
	return (
		/^src\/public\/(?:[^/]+\.json|lp-tokens\/[^/]+\.json)$/.test(path) &&
		!/^src\/public\/(?:PermitInfo\.|TokenSupply\.|TokenWarnings\.|TokenRanking\.|SolanaOverrides\.json)/.test(
			path,
		)
	);
}

/** Only top-level token entries confer membership, never symbols or extension addresses. */
export function addressesInList(value: unknown, chainId: number): string[] {
	const list = z
		.object({
			name: z.string(),
			tokens: z.array(z.object({ chainId: z.number().int().positive(), address: z.string() })),
		})
		.parse(value);
	return list.tokens
		.filter((token) => token.chainId === chainId)
		.map((token) => address.parse(token.address).toLowerCase());
}

async function readJson(fetcher: typeof fetch, url: string, signal: AbortSignal): Promise<unknown> {
	const response = await fetcher(url, {
		signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
		headers: { Accept: "application/json" },
	});
	if (!response.ok || !response.body)
		throw new Error(`Token-list download failed: HTTP ${response.status} at ${url}`);
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > MAX_RESPONSE_BYTES) throw new Error("Token-list response exceeds size limit");
			chunks.push(value);
		}
	} finally {
		await reader.cancel();
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

/** Resolve one revision, then fetch the complete union from that immutable tree. */
export function createTokenListDownloader(fetcher: typeof fetch = fetch): DownloadTokenList {
	return async (chainId, currentRevision) => {
		const controller = new AbortController();
		const signal = AbortSignal.any([AbortSignal.timeout(120_000), controller.signal]);
		const { sha } = z
			.object({ sha: revisionSchema })
			.parse(await readJson(fetcher, `${REPOSITORY}/commits/main`, signal));
		if (sha === currentRevision) return null;
		const tree = z
			.object({
				truncated: z.literal(false),
				tree: z.array(z.object({ path: z.string(), type: z.string() })),
			})
			.parse(await readJson(fetcher, `${REPOSITORY}/git/trees/${sha}?recursive=1`, signal));
		const sourceFiles = tree.tree
			.filter((entry) => entry.type === "blob" && isTokenListPath(entry.path))
			.map((entry) => entry.path)
			.sort();
		if (sourceFiles.length === 0 || sourceFiles.length > 200)
			throw new Error("Unexpected token-list file count");
		const addresses = new Set<string>();
		let next = 0;
		// Bounded downloads, all required to succeed before anything is published.
		try {
			await Promise.all(
				Array.from({ length: Math.min(4, sourceFiles.length) }, async () => {
					while (next < sourceFiles.length) {
						const file = sourceFiles[next++];
						if (!file) break;
						const data = await readJson(fetcher, `${RAW}/${sha}/${file}`, signal);
						for (const token of addressesInList(data, chainId)) addresses.add(token);
					}
				}),
			);
		} catch (err) {
			controller.abort();
			throw err;
		}

		if (addresses.size === 0 || addresses.size > 50_000)
			throw new Error(`No usable token-list snapshot for chain ${chainId}, or snapshot too large`);
		return { revision: sha, addresses: [...addresses].sort(), sourceFiles };
	};
}
