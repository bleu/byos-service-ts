import { afterEach, describe, expect, it, vi } from "vitest";
import { BinanceClient } from "./binance-client.js";

const token = "0x0000000000000000000000000000000000000001" as const;

afterEach(() => vi.unstubAllGlobals());

describe("Binance slippage encoding", () => {
	it.each([
		[0, "0"],
		[5, "0.05"],
		[50, "0.5"],
	] as const)("encodes %i bps as %s percent in both requests", async (bps, percent) => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: [] })))
			.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { tx: {} } })));
		vi.stubGlobal("fetch", fetchMock);
		const client = new BinanceClient("test-key", "test-secret", 56);
		await client.getQuotes(token, token, 100n, token, bps);
		await client.buildSwap("quote-1", token, token, 100n, token, bps);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		for (const [url] of fetchMock.mock.calls) {
			expect(new URL(String(url)).searchParams.get("slippagePercent")).toBe(percent);
		}
	});
});

describe("Binance Avalanche requests", () => {
	it("uses configured chain 43114 for both quote and swap requests", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: [] })))
			.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { tx: {} } })));
		vi.stubGlobal("fetch", fetchMock);
		const client = new BinanceClient("test-key", "test-secret", 43114);
		await client.getQuotes(token, token, 100n, token, 50);
		await client.buildSwap("quote-1", token, token, 100n, token, 50);
		for (const [url] of fetchMock.mock.calls) {
			expect(new URL(String(url)).searchParams.get("binanceChainId")).toBe("43114");
		}
	});
});

describe("Binance API errors", () => {
	it.each(["quote", "swap"] as const)(
		"includes msg and code from a failed %s response",
		async (request) => {
			vi.stubGlobal(
				"fetch",
				vi
					.fn<typeof fetch>()
					.mockResolvedValue(
						new Response(JSON.stringify({ success: false, code: 40103, msg: "Timestamp expired" })),
					),
			);
			const client = new BinanceClient("test-key", "test-secret", 43114);
			const result =
				request === "quote"
					? client.getQuotes(token, token, 100n, token, 50)
					: client.buildSwap("quote-1", token, token, 100n, token, 50);
			await expect(result).rejects.toThrow("Binance API error [40103]: Timestamp expired");
		},
	);
});
