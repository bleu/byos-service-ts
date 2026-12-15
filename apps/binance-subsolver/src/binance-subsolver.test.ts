import { byosDomain } from "@byos/common";
import type { ByosClient, OrderbookOrder, RouteBidder } from "@byos/subsolver-core";
import { ByosRateLimitError, OrderFilter, RequestBudget } from "@byos/subsolver-core";
import pino from "pino";
import { decodeFunctionData, erc20Abi, maxUint256 } from "viem";
import { describe, expect, it, vi } from "vitest";
import { ensoRouterAbi } from "./abis/enso-router.js";
import { ensoShortcutsAbi } from "./abis/enso-shortcuts.js";
import type { BinanceClient } from "./binance-client.js";
import { BinanceSubsolver } from "./binance-subsolver.js";
import type { BuyTokenSweep } from "./buy-token-sweep.js";
import type { Config } from "./config.js";

const factory = "0x0000000000000000000000000000000000000001" as const;
const trampolineAddress = "0x0000000000000000000000000000000000000005" as const;
const logger = pino({ level: "silent" });

const config: Config = {
	simulationConcurrency: 32,
	significantNativeTokenWei: 10n ** 18n,
	shouldSweepBuyTokens: false,
	solvePort: 3001,
	discoveryMethod: "orderbook",
	discoveryUrl: "http://orderbook",
	byosUrl: "http://byos",
	rpcUrl: "http://rpc",
	privateKey: "0x01",
	logLevel: "silent",
	jsonLogs: true,
	chainId: 56,
	trampolineFactory: factory,
	binanceApiKey: "key",
	binanceSecretKey: "secret",
	gpv2Settlement: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41",
	binanceSlippageBps: 50,
	correlatedSlippageBps: 5,
	binanceQuoteConcurrency: 1,
	byosRequestsPerMinute: 100,
	byosReadReserve: 10,
	proposalRefreshIntervalSeconds: 15,
	proposalTtlSeconds: 60,
	pollIntervalSeconds: 2,
	closeToExecutionTopN: 20,
};

function order(index: number): OrderbookOrder {
	const uid = `0x${index.toString(16).padStart(2, "0")}` as `0x${string}`;
	return {
		uid,
		sellToken: "0x0000000000000000000000000000000000000003",
		buyToken: "0x0000000000000000000000000000000000000004",
		sellAmount: 100n,
		buyAmount: 90n,
		kind: "sell",
		fullSellAmount: 100n,
		fullBuyAmount: 90n,
		estimatedNativeSurplus: 0n,
		nativeBuyValue: 0n,
		nativeSellValue: 0n,
	};
}

function subsolver(
	proposals: ReturnType<typeof vi.fn>,
	orders: readonly OrderbookOrder[],
): BinanceSubsolver {
	const byos = {
		proposals,
		isTerminal: () => false,
	} as unknown as ByosClient;
	const binanceClient = {
		getQuote: vi.fn(async () => null),
	} as unknown as BinanceClient;
	return new BinanceSubsolver(
		config,
		{ solvableOrders: async () => [...orders] },
		byos,
		binanceClient,
		trampolineAddress,
		byosDomain(56, trampolineAddress),
		async () => "0x" as `0x${string}`,
		logger,
		new RequestBudget(),
		new OrderFilter({ closeToExecutionTopN: config.closeToExecutionTopN }),
		async (_order, route) => route,
	);
}

describe("BinanceSubsolver", () => {
	it("keeps its last known live proposals when a later synchronization fails", async () => {
		const liveOrder = order(1);
		const proposals = vi
			.fn()
			.mockResolvedValueOnce([
				{ id: 7, orderUid: liveOrder.uid, validUntil: 200n, status: "active" },
			])
			.mockRejectedValueOnce(new Error("BYOS unavailable"));
		const solver = subsolver(proposals, [liveOrder]);

		await expect(solver.synchronize(100n)).resolves.toBe(true);
		await expect(solver.synchronize(101n)).resolves.toBe(false);
		// pollOnce should not call Binance since the order is already live
		await solver.pollOnce(102n);

		// proposals() called twice (sync + failed sync), Binance never queried
		expect(proposals).toHaveBeenCalledTimes(2);
	});

	it("uses the synchronized proposal list instead of re-quoting each order", async () => {
		const orders = Array.from({ length: 25 }, (_, index) => order(index + 1));
		const proposals = vi.fn(async () =>
			orders.map((liveOrder, index) => ({
				id: index + 1,
				orderUid: liveOrder.uid,
				validUntil: 200n,
				status: "active",
			})),
		);
		const solver = subsolver(proposals, orders);

		await solver.synchronize(100n);
		await solver.pollOnce(101n);

		// proposals() called once; all orders are live so Binance skips them
		expect(proposals).toHaveBeenCalledTimes(1);
	});
});

describe("Binance correlated slippage", () => {
	const usdt = "0x55d398326f99059ff775485246999027b3197955" as const;
	const usdc = "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d" as const;
	const wbnb = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c" as const;

	it.each([
		{ chainId: 56, correlatedSlippageBps: 5, expected: 5 },
		{ chainId: 56, correlatedSlippageBps: 0, expected: 0 },
		{ chainId: 56, correlatedSlippageBps: 7, expected: 7 },
		{ chainId: 1, correlatedSlippageBps: 5, expected: 80 },
	])(
		"uses $expected bps for stablecoin pairs on chain $chainId and preserves parallel unrelated quotes",
		async ({ chainId, correlatedSlippageBps, expected }) => {
			const cfg = {
				...config,
				chainId,
				correlatedSlippageBps,
				binanceSlippageBps: 80,
				binanceQuoteConcurrency: 2,
			};
			const orders = [
				{ ...order(1), sellToken: usdt, buyToken: usdc },
				{ ...order(2), sellToken: usdt, buyToken: wbnb },
			];
			const quotes = ["quote-1", "quote-2"].map((quoteId) => ({
				quoteId,
				vendorName: "test",
				executionMode: "SWAP" as const,
				binanceChainId: String(chainId),
				fromTokenAmount: "100",
				toTokenAmount: "120",
				tradeFee: "0",
				estimateGasFee: "0",
				priceImpactPercent: "0",
				router: factory,
				approveTarget: factory,
				isBest: true,
				feeAmount: null,
				feeToken: null,
				actualSwapAmount: null,
			}));
			const getQuotes = vi.fn<BinanceClient["getQuotes"]>(async () => quotes);
			const buildSwap = vi.fn<BinanceClient["buildSwap"]>(async () => ({
				from: trampolineAddress,
				to: factory,
				data: "0xdead",
				value: "0",
				gas: "1",
				gasPrice: "1",
				minReceiveAmount: "110",
				slippagePercent: "0.05",
			}));
			const submit = vi.fn<ByosClient["submit"]>(async () => 1);
			const byos = {
				proposals: async () => [],
				isTerminal: () => false,
				submit,
			} as unknown as ByosClient;
			const subSolver = new BinanceSubsolver(
				cfg,
				{ solvableOrders: async () => orders },
				byos,
				{ getQuotes, buildSwap } as unknown as BinanceClient,
				trampolineAddress,
				byosDomain(chainId, trampolineAddress),
				async () => "0x",
				logger,
				new RequestBudget(),
				new OrderFilter({ closeToExecutionTopN: 20 }),
				async (_order, route) => route,
			);
			await subSolver.pollOnce(100n);
			expect(getQuotes).toHaveBeenCalledTimes(2);
			expect(buildSwap).toHaveBeenCalledTimes(4);
			for (const [buyToken, bps] of [
				[usdc, expected],
				[wbnb, 80],
			] as const) {
				expect(getQuotes).toHaveBeenCalledWith(usdt, buyToken, 100n, trampolineAddress, bps);
				for (const quote of quotes) {
					expect(buildSwap).toHaveBeenCalledWith(
						quote.quoteId,
						usdt,
						buyToken,
						100n,
						trampolineAddress,
						bps,
					);
				}
			}
			expect(submit).toHaveBeenCalledTimes(2);
			for (const [proposal] of submit.mock.calls) {
				expect(proposal).toMatchObject({ minBuyAmount: 110n, quoteBuyAmount: 110n });
			}
		},
	);
});

describe("Binance route alternatives", () => {
	function setup(
		options: {
			failSubmission?: boolean;
			rateLimited?: boolean;
			budget?: RequestBudget;
			nativeSellValue?: bigint;
			significantNativeTokenWei?: bigint;
			bidRoute?: RouteBidder;
			pipelineConcurrency?: number;
			sweep?: BuyTokenSweep;
		} = {},
	) {
		const quotes = ["long", "third", "broken", "short", "second", "duplicate", "below-limit"];
		const getQuotes = vi.fn(async () =>
			quotes.map((quoteId) => ({
				quoteId,
				toTokenAmount: (
					{
						long: "150",
						short: "140",
						duplicate: "140",
						second: "130",
						third: "120",
						broken: "100",
						"below-limit": "90",
					} as Record<string, string>
				)[quoteId]!,
				approveTarget: factory,
			})),
		);
		const data: Record<string, `0x${string}`> = {
			long: "0x11111111",
			third: "0x333333",
			short: "0x11",
			second: "0x2222",
			duplicate: "0x11",
			"below-limit": "0x",
		};
		const buildSwap = vi.fn(async (quoteId: string) => {
			if (quoteId === "broken") throw new Error("vendor unavailable");
			return {
				from: trampolineAddress,
				to: factory,
				data: data[quoteId],
				value: "0",
				minReceiveAmount: quoteId === "below-limit" ? "80" : "110",
			};
		});
		let submissionCount = 0;
		const submit = vi.fn<ByosClient["submit"]>(async () => {
			submissionCount++;
			if (options.rateLimited) throw new ByosRateLimitError(60_000);
			if (options.failSubmission && submissionCount === 1) throw new Error("SimFailed");
			return submissionCount;
		});
		const solvableOrders = vi.fn(async () => [
			{ ...order(1), nativeSellValue: options.nativeSellValue ?? 10n ** 18n + 1n },
		]);
		const solver = new BinanceSubsolver(
			{
				...config,
				binanceQuoteConcurrency: options.pipelineConcurrency ?? config.binanceQuoteConcurrency,
				significantNativeTokenWei:
					options.significantNativeTokenWei ?? config.significantNativeTokenWei,
				shouldSweepBuyTokens: !!options.sweep,
				weirollContract: options.sweep?.router,
			},
			{ solvableOrders },
			{ proposals: async () => [], isTerminal: () => false, submit } as unknown as ByosClient,
			{ getQuotes, buildSwap } as unknown as BinanceClient,
			trampolineAddress,
			byosDomain(56, trampolineAddress),
			async () => "0x",
			logger,
			options.budget ?? new RequestBudget(),
			new OrderFilter({ closeToExecutionTopN: 20 }),
			options.bidRoute ?? (async (_order, route) => route),
			options.sweep,
		);
		return { solver, submit, buildSwap, getQuotes, solvableOrders };
	}

	it("submits stronger equal amounts only for routes whose local simulation succeeds", async () => {
		const bidRoute = vi
			.fn<RouteBidder>()
			.mockResolvedValueOnce(null)
			.mockImplementation(async (_order, route) => ({
				...route,
				minBuyAmount: 115n,
				quoteBuyAmount: 115n,
				gasLimit: 1_000_000n,
			}));
		const { solver, submit } = setup({ bidRoute });
		await solver.pollOnce(100n);
		expect(bidRoute).toHaveBeenCalledTimes(4);
		expect(submit).toHaveBeenCalledTimes(3);
		for (const [proposal] of submit.mock.calls)
			expect(proposal).toMatchObject({ minBuyAmount: 115n, quoteBuyAmount: 115n });
	});

	it("passes its configured significance threshold into route selection", async () => {
		const { solver, submit } = setup({ nativeSellValue: 2n, significantNativeTokenWei: 1n });
		await solver.pollOnce(100n);
		expect(submit).toHaveBeenCalledTimes(4);
	});

	it("preserves the fixed minimum transfer when sweeping is disabled", async () => {
		const { solver, submit } = setup();
		await solver.pollOnce(100n);
		for (const [proposal] of submit.mock.calls) {
			expect(proposal.interactions).toHaveLength(3);
			expect(proposal.interactions[2]!.target).toBe(order(1).buyToken);
			expect(
				decodeFunctionData({ abi: erc20Abi, data: proposal.interactions[2]!.callData }),
			).toEqual({
				functionName: "transfer",
				args: [config.gpv2Settlement, 110n],
			});
		}
	});

	it("sweeps each alternative with a temporary executor approval and preserves the signed quote", async () => {
		const sweep: BuyTokenSweep = {
			router: "0xF75584eF6673aD213a685a1B58Cc0330B8eA22Cf",
			executor: "0x4Fe93ebC4Ce6Ae4f81601cC7Ce7139023919E003",
		};
		const { solver, submit } = setup({ sweep });
		await solver.pollOnce(100n);
		expect(submit).toHaveBeenCalledTimes(4);
		for (const [proposal] of submit.mock.calls) {
			expect(proposal).toMatchObject({ minBuyAmount: 110n, quoteBuyAmount: 110n });
			expect(proposal.interactions).toHaveLength(5);
			const [approve, execute, revoke] = proposal.interactions.slice(2);
			if (!approve || !execute || !revoke) throw new Error("Missing sweep interactions");
			expect(approve.target).toBe(order(1).buyToken);
			expect(revoke.target).toBe(order(1).buyToken);
			expect(decodeFunctionData({ abi: erc20Abi, data: approve.callData })).toEqual({
				functionName: "approve",
				args: [sweep.executor, maxUint256],
			});
			expect(decodeFunctionData({ abi: erc20Abi, data: revoke.callData })).toEqual({
				functionName: "approve",
				args: [sweep.executor, 0n],
			});
			expect(execute.target).toBe(sweep.router);
			const route = decodeFunctionData({ abi: ensoRouterAbi, data: execute.callData });
			expect(route.functionName).toBe("routeMulti");
			if (route.functionName !== "routeMulti") throw new Error("expected routeMulti");
			expect(route.args[0]).toEqual([]);
			const program = decodeFunctionData({ abi: ensoShortcutsAbi, data: route.args[1] });
			expect(program.functionName).toBe("executeShortcut");
			if (program.functionName !== "executeShortcut") throw new Error("expected executeShortcut");
			expect(program.args[2]).toHaveLength(2);
		}
	});

	it("submits all distinct viable routes, despite a failed build", async () => {
		const { solver, submit } = setup();
		await solver.pollOnce(100n);
		expect(submit.mock.calls.map(([p]) => p.interactions[1]?.callData)).toEqual([
			"0x11111111",
			"0x11",
			"0x2222",
			"0x333333",
		]);
		expect(new Set(submit.mock.calls.map(([p]) => p.nonce)).size).toBe(4);
		expect(submit.mock.calls.every(([p]) => p.orderUid === order(1).uid)).toBe(true);
		await solver.pollOnce(101n);
		expect(submit).toHaveBeenCalledTimes(4);
	});

	it.each([0n, 10n ** 18n - 1n])(
		"builds only the two highest-output quotes below the native sell-value threshold %s",
		async (nativeSellValue) => {
			const { solver, submit, buildSwap } = setup({ nativeSellValue });
			await solver.pollOnce(100n);
			expect(submit.mock.calls.map(([proposal]) => proposal.interactions[1]?.callData)).toEqual([
				"0x11111111",
				"0x11",
			]);
			expect(buildSwap.mock.calls.map(([id]) => id)).toEqual(["long", "short"]);
		},
	);

	it("still submits siblings after one proposal fails BYOS simulation", async () => {
		const { solver, submit } = setup({ failSubmission: true });
		await solver.pollOnce(100n);
		expect(submit).toHaveBeenCalledTimes(4);
	});

	it("stops sibling submissions on HTTP 429 and observes the retry window", async () => {
		const { solver, submit } = setup({ rateLimited: true });
		await solver.pollOnce(100n);
		expect(submit).toHaveBeenCalledTimes(1);
		await solver.pollOnce(101n);
		expect(submit).toHaveBeenCalledTimes(1);
	});

	it("charges the submission budget for each alternative", async () => {
		const { solver, submit } = setup({ budget: new RequestBudget(4, 1) });
		await solver.pollOnce(100n);
		expect(submit).toHaveBeenCalledTimes(2);
	});

	it("uses every quote at the threshold", async () => {
		const { solver, buildSwap } = setup({ nativeSellValue: config.significantNativeTokenWei });
		await solver.pollOnce(100n);
		expect(buildSwap).toHaveBeenCalledTimes(7);
	});

	it("submits a ready sibling while another build remains blocked", async () => {
		const { solver, submit, buildSwap } = setup({ pipelineConcurrency: 2 });
		const original = buildSwap.getMockImplementation()!;
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		buildSwap.mockImplementation(async (id) => {
			if (id === "long") await blocked;
			return original(id);
		});
		const done = solver.pollOnce(100n);
		try {
			await vi.waitFor(() =>
				expect(submit.mock.calls.some(([p]) => p.interactions[1]?.callData === "0x11")).toBe(true),
			);
			expect(submit.mock.calls.some(([p]) => p.interactions[1]?.callData === "0x11111111")).toBe(
				false,
			);
		} finally {
			release();
			await done;
		}
	});

	it("holds the pipeline cap until downstream simulation and submission finish", async () => {
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const bidRoute = vi.fn<RouteBidder>(async (_order, route) => {
			await blocked;
			return route;
		});
		const { solver, buildSwap } = setup({ bidRoute, pipelineConcurrency: 2 });
		const done = solver.pollOnce(100n);
		try {
			await vi.waitFor(() => expect(bidRoute).toHaveBeenCalledTimes(2));
			expect(buildSwap).toHaveBeenCalledTimes(2);
		} finally {
			release();
			await done;
		}
	});

	it("shares pipeline slots across overlapping auction cycles", async () => {
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const bidRoute = vi.fn<RouteBidder>(async (_order, route) => {
			await blocked;
			return route;
		});
		const { solver, buildSwap, getQuotes, solvableOrders } = setup({
			bidRoute,
			pipelineConcurrency: 2,
		});
		const first = solver.pollOnce(100n);
		let second: Promise<void> | undefined;
		try {
			await vi.waitFor(() => expect(bidRoute).toHaveBeenCalledTimes(2));
			solvableOrders.mockResolvedValue([{ ...order(2), nativeSellValue: 10n ** 18n + 1n }]);
			second = solver.pollOnce(101n);
			await vi.waitFor(() => expect(getQuotes).toHaveBeenCalledTimes(2));
			expect(buildSwap).toHaveBeenCalledTimes(2);
		} finally {
			release();
			await Promise.all([first, second]);
		}
	});

	it("does not let a slow simulation hold back a sibling submission", async () => {
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const bidRoute: RouteBidder = async (_order, route) => {
			if (route.interactions[1]?.callData === "0x11111111") await blocked;
			return route;
		};
		const { solver, submit } = setup({ bidRoute, pipelineConcurrency: 2 });
		const done = solver.pollOnce(100n);
		try {
			await vi.waitFor(() =>
				expect(submit.mock.calls.some(([p]) => p.interactions[1]?.callData === "0x11")).toBe(true),
			);
			expect(submit.mock.calls.some(([p]) => p.interactions[1]?.callData === "0x11111111")).toBe(
				false,
			);
		} finally {
			release();
			await done;
		}
	});
});

describe("Binance overlapping auction cycles", () => {
	function setup(orders: OrderbookOrder[]) {
		const gates = new Map<bigint, () => void>();
		const getQuotes = vi.fn(async (_sell: string, _buy: string, amount: bigint) => {
			// Orders with a gated amount wait until the test releases them.
			if (gates.has(amount)) await new Promise<void>((resolve) => gates.set(amount, resolve));
			return [{ quoteId: `q-${amount}`, approveTarget: factory, toTokenAmount: "1100" }];
		});
		const buildSwap = vi.fn(async () => ({
			from: trampolineAddress,
			to: factory,
			data: "0x11",
			value: "0",
			minReceiveAmount: "1000",
		}));
		let submitted = 0;
		const submit = vi.fn<ByosClient["submit"]>(async () => ++submitted);
		const proposals = vi.fn(async () => []);
		const solver = new BinanceSubsolver(
			{ ...config, binanceQuoteConcurrency: 2 },
			{ solvableOrders: async () => orders },
			{ proposals, isTerminal: () => false, submit } as unknown as ByosClient,
			{ getQuotes, buildSwap } as unknown as BinanceClient,
			trampolineAddress,
			byosDomain(56, trampolineAddress),
			async () => "0x",
			logger,
			new RequestBudget(),
			new OrderFilter({ closeToExecutionTopN: 20 }),
			async (_order, route) => route,
		);
		const gate = (amount: bigint) => gates.set(amount, () => {});
		const release = (amount: bigint) => gates.get(amount)?.();
		const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
		return { solver, getQuotes, submit, proposals, gate, release, settle };
	}

	it("does not re-quote an order that an earlier cycle is still quoting", async () => {
		const { solver, getQuotes, submit, gate, release, settle } = setup([order(1)]);
		gate(100n);
		const first = solver.pollOnce(100n);
		await settle();
		await solver.pollOnce(101n);
		expect(getQuotes).toHaveBeenCalledTimes(1);
		release(100n);
		await first;
		expect(submit).toHaveBeenCalledTimes(1);
	});

	it("submits a ready route without waiting for a slower order", async () => {
		const slow = { ...order(2), sellAmount: 200n, fullSellAmount: 200n };
		const { solver, submit, gate, release, settle } = setup([order(1), slow]);
		gate(200n);
		const cycle = solver.pollOnce(100n);
		await settle();
		expect(submit.mock.calls.map(([proposal]) => proposal.orderUid)).toEqual([order(1).uid]);
		release(200n);
		await cycle;
		expect(submit).toHaveBeenCalledTimes(2);
	});

	it("shares one proposal-state read between overlapping cycles", async () => {
		const { solver, proposals } = setup([]);
		await Promise.all([solver.synchronize(100n), solver.synchronize(100n)]);
		expect(proposals).toHaveBeenCalledTimes(1);
	});
});
