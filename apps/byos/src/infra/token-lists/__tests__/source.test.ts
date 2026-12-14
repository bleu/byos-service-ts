import { describe, expect, it, vi } from "vitest";
import { addressesInList, createTokenListDownloader, isTokenListPath } from "../source.js";

const A = `0x${"ab".repeat(20)}`;
const B = `0x${"cd".repeat(20)}`;
const REVISION = "a".repeat(40);
const list = (tokens: unknown[]) => ({ name: "Test", tokens });
const token = (address: string, chainId = 56) => ({ address, chainId });

function upstream(
	files: Record<string, unknown>,
	overrides: { truncated?: boolean; failure?: string } = {},
) {
	const fetcher = vi.fn<typeof fetch>(async (input) => {
		const url = String(input);
		if (url.endsWith("/commits/main")) return Response.json({ sha: REVISION });
		if (url.includes("/git/trees/"))
			return Response.json({
				truncated: overrides.truncated ?? false,
				tree: Object.keys(files).map((path) => ({ path, type: "blob" })),
			});
		const path = url.split(`/${REVISION}/`)[1];
		if (!path || path === overrides.failure || !(path in files))
			return new Response(null, { status: 503 });
		return Response.json(files[path]);
	});
	return { download: createTokenListDownloader(fetcher), fetcher };
}

describe("CoW token-list source", () => {
	it.each([
		"CowSwap.json",
		"CoinGecko.56.json",
		"CoinGeckoRwa.56.json",
		"CoinGecko.json",
		"ArbitrumOneCoingeckoTokensList.json",
		"CowSwapSepolia.json",
		"lp-tokens/curve.json",
	])("includes positive list %s", (file) => {
		expect(isTokenListPath(`src/public/${file}`)).toBe(true);
	});
	it.each([
		"PermitInfo.56.json",
		"TokenSupply.56.json",
		"TokenRanking.1000000001.json",
		"TokenWarnings.1000000001.json",
		"SolanaOverrides.json",
		`images/56/${A}/info.json`,
	])("excludes metadata %s", (file) => {
		expect(isTokenListPath(`src/public/${file}`)).toBe(false);
	});
	it("matches chain and address, ignoring symbols, bridge addresses and underlying tokens", () => {
		expect(
			addressesInList(
				list([
					{
						...token(A.toUpperCase().replace("0X", "0x")),
						symbol: "USDC",
						extensions: { tokens: B },
					},
					token(B, 1),
				]),
				56,
			),
		).toEqual([A]);
		expect(() => addressesInList(list([token("invalid")]), 56)).toThrow();
	});
	it("unions every positive list from one revision, deduplicating addresses", async () => {
		const { download, fetcher } = upstream({
			"src/public/CowSwap.json": list([token(A), token(B, 1)]),
			"src/public/CoinGeckoRwa.56.json": list([token(B), token(A)]),
			"src/public/lp-tokens/curve.json": list([]),
			"src/public/PermitInfo.56.json": { [B]: { type: "unsupported" } },
			"src/public/images/56/logo/info.json": { address: B },
		});
		const snapshot = await download(56);
		expect(snapshot).toEqual({
			revision: REVISION,
			addresses: [A, B],
			sourceFiles: [
				"src/public/CoinGeckoRwa.56.json",
				"src/public/CowSwap.json",
				"src/public/lp-tokens/curve.json",
			],
		});
		const urls = fetcher.mock.calls.map(([url]) => String(url));
		expect(urls.filter((url) => url.startsWith("https://raw.githubusercontent.com/"))).toHaveLength(
			3,
		);
		for (const url of urls.filter((url) => url.startsWith("https://raw.githubusercontent.com/")))
			expect(url).toContain(`/${REVISION}/`);
	});
	it("checks only the revision when nothing changed", async () => {
		const { download, fetcher } = upstream({});
		await expect(download(56, REVISION)).resolves.toBeNull();
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
	it("rejects a partial download instead of returning a smaller union", async () => {
		const { download } = upstream(
			{
				"src/public/CowSwap.json": list([token(A)]),
				"src/public/Uniswap.56.json": list([token(B)]),
			},
			{ failure: "src/public/Uniswap.56.json" },
		);
		await expect(download(56)).rejects.toThrow("HTTP 503");
	});
	it("rejects truncated discovery", async () => {
		const { download } = upstream(
			{ "src/public/CowSwap.json": list([token(A)]) },
			{ truncated: true },
		);
		await expect(download(56)).rejects.toThrow();
	});
	it("rejects an empty chain snapshot", async () => {
		const { download } = upstream({ "src/public/CowSwap.json": list([token(A, 1)]) });
		await expect(download(56)).rejects.toThrow("No usable token-list snapshot");
	});
	it("rejects malformed list content", async () => {
		const { download } = upstream({ "src/public/CowSwap.json": { tokens: { [A]: true } } });
		await expect(download(56)).rejects.toThrow();
	});
});
