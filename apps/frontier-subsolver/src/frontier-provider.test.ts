import { BUY_ETH_ADDRESS } from "@byos/common";
import { decodeFunctionData, erc20Abi } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aggregatorBatchRouterAbi } from "./abis/aggregator-batch-router.js";
import {
	createFrontierProvider,
	FRONTIER_BATCH_ROUTER,
	FRONTIER_VAULT,
} from "./frontier-provider.js";

const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const weth = "0x4200000000000000000000000000000000000006";
const wrapped = "0xe298b938631f750dd409fb18227c4a23dcdaab9b";
const pool = "0xc2476d038d1f222f6b9364aab362679b415eec4c";
const zero = "0x0000000000000000000000000000000000000000";
const order = {
	uid: "0x1",
	chainId: 8453,
	sellToken: usdc,
	buyToken: weth,
	remainingSell: 12_345_678n,
	scaledLimitBuy: 99n,
} as const;

const initialPath = {
	protocolVersion: 3,
	inputAmountRaw: "10000000",
	outputAmountRaw: "100",
	pools: [pool, wrapped],
	isBuffer: [false, true],
	tokens: [{ address: usdc }, { address: wrapped }, { address: weth }],
};
const splitQuote = {
	protocolVersion: 3,
	swapAmountRaw: "12345678",
	returnAmountRaw: "130",
	tokenIn: usdc,
	tokenOut: weth,
	swaps: [{ userData: "0x" }],
	paths: [
		initialPath,
		{
			protocolVersion: 3,
			inputAmountRaw: "2345678",
			outputAmountRaw: "30",
			pools: [pool],
			isBuffer: [false],
			tokens: [{ address: usdc }, { address: weth }],
		},
	],
};

function providerWithResponse(payload: unknown) {
	const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(payload));
	vi.stubGlobal("fetch", fetch);
	const readDecimals = vi.fn(async () => 6);
	const provider = createFrontierProvider({
		endpoint: "https://frontier.example/graphql",
		timeoutMs: 5000,
		slippageBps: 50,
		proposalTtlSeconds: 60,
		trampoline: "0x0000000000000000000000000000000000000001",
		settlement: "0x0000000000000000000000000000000000000002",
		sweep: {
			router: "0x0000000000000000000000000000000000000003",
			executor: "0x0000000000000000000000000000000000000004",
		},
		readDecimals,
	});
	return { provider, fetch, readDecimals };
}

describe("Frontier provider", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("quotes human units and encodes the full split input and ERC-4626 hop", async () => {
		const { provider, fetch, readDecimals } = providerWithResponse({
			data: { sorGetSwapPaths: splitQuote },
		});
		const route = await provider.quote(order);
		expect(route).toMatchObject({
			minBuyAmount: 128n,
			quoteBuyAmount: 128n,
			expectedBuyAmount: 130n,
		});
		expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).variables).toEqual({
			chain: "BASE",
			swapType: "EXACT_IN",
			swapAmount: "12.345678",
			tokenIn: usdc,
			tokenOut: weth,
		});
		const [prepay, swap, approve, sweep, clear] = route!.interactions;
		expect(prepay?.target).toBe(usdc);
		expect(decodeFunctionData({ abi: erc20Abi, data: prepay!.callData }).args).toEqual([
			FRONTIER_VAULT,
			order.remainingSell,
		]);
		expect(swap?.target).toBe(FRONTIER_BATCH_ROUTER);
		const { args } = decodeFunctionData({ abi: aggregatorBatchRouterAbi, data: swap!.callData });
		expect(args[0]).toMatchObject([
			{
				exactAmountIn: 10_000_000n,
				minAmountOut: 99n,
				steps: [{ isBuffer: false }, { isBuffer: true }],
			},
			{ exactAmountIn: 2_345_678n, minAmountOut: 29n, steps: [{ isBuffer: false }] },
		]);
		expect(args[1]).toBe(route?.validUntil);
		expect(approve?.target).toBe(weth);
		expect(sweep?.target).toBe("0x0000000000000000000000000000000000000003");
		expect(decodeFunctionData({ abi: erc20Abi, data: clear!.callData }).args?.[1]).toBe(0n);
		await provider.quote(order);
		expect(readDecimals).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ ...splitQuote, swapAmountRaw: "1" },
		{ ...splitQuote, returnAmountRaw: "131" },
		{ ...splitQuote, paths: [{ ...initialPath, isBuffer: [false] }] },
		{ ...splitQuote, swaps: [{ userData: "0x1234" }] },
	])("rejects a quote whose paths or amounts cannot be executed", async (quote) => {
		const { provider } = providerWithResponse({ data: { sorGetSwapPaths: quote } });
		await expect(provider.quote(order)).rejects.toThrow("Frontier");
	});

	it("drops empty, out-of-limit, and unsupported orders", async () => {
		const { provider, fetch } = providerWithResponse({ data: { sorGetSwapPaths: splitQuote } });
		for (const buyToken of [BUY_ETH_ADDRESS, usdc, zero] as const) {
			expect(await provider.quote({ ...order, buyToken })).toBeNull();
		}
		expect(await provider.quote({ ...order, chainId: 56 })).toBeNull();
		expect(fetch).not.toHaveBeenCalled();
		expect(await provider.quote({ ...order, scaledLimitBuy: 129n })).toBeNull();
		fetch.mockResolvedValueOnce(
			Response.json({
				data: { sorGetSwapPaths: { ...splitQuote, paths: [], swaps: [], returnAmountRaw: "0" } },
			}),
		);
		expect(await provider.quote(order)).toBeNull();
	});
});
