import type { byosDomain } from "@byos/common";
import {
	type ByosClient,
	type CandidateOrder,
	createPollingSubsolver,
	type OrderbookClient,
	type OrderFilter,
	type ProviderRoute,
	type RequestBudget,
	type RouteBidder,
	type RouteProvider,
	selectSlippageBps,
} from "@byos/subsolver-core";
import type pino from "pino";
import { type Address, encodeFunctionData, erc20Abi, maxUint256 } from "viem";
import type { BinanceClient } from "./binance-client.js";
import { type BuyTokenSweep, encodeBuyTokenSweep } from "./buy-token-sweep.js";
import type { Config } from "./config.js";

class BinanceProvider implements RouteProvider {
	readonly name = "binance";
	private active = 0;
	private readonly waiting: Array<() => void> = [];

	constructor(
		private readonly client: BinanceClient,
		private readonly trampoline: Address,
		private readonly settlement: Address,
		private readonly config: Pick<
			Config,
			| "chainId"
			| "binanceSlippageBps"
			| "correlatedSlippageBps"
			| "significantNativeTokenWei"
			| "binanceQuoteConcurrency"
		>,
		private readonly buyTokenSweep?: BuyTokenSweep,
	) {}

	async quote(order: CandidateOrder): Promise<ProviderRoute | null> {
		return (await this.quoteMany(order))[0] ?? null;
	}

	async quoteMany(order: CandidateOrder): Promise<ProviderRoute[]> {
		const routes: ProviderRoute[] = [];
		await this.streamRoutes(order, async (route) => {
			routes.push(route);
		});
		return routes;
	}

	async streamRoutes(
		order: CandidateOrder,
		onRoute: (route: ProviderRoute) => Promise<void>,
	): Promise<void> {
		const slippageBps = selectSlippageBps({
			chainId: this.config.chainId,
			sellToken: order.sellToken,
			buyToken: order.buyToken,
			defaultSlippageBps: this.config.binanceSlippageBps,
			correlatedSlippageBps: this.config.correlatedSlippageBps,
		});
		const quotes = await this.client.getQuotes(
			order.sellToken,
			order.buyToken,
			order.remainingSell,
			this.trampoline,
			slippageBps,
		);
		const quoteIds = new Set<string>();
		const ranked = quotes
			.filter((quote) => {
				if (quoteIds.has(quote.quoteId)) return false;
				quoteIds.add(quote.quoteId);
				return true;
			})
			.sort((a, b) => {
				const left = BigInt(a.toTokenAmount);
				const right = BigInt(b.toTokenAmount);
				return left === right ? 0 : left > right ? -1 : 1;
			});
		const selected =
			(order.nativeSellValue ?? 0n) < this.config.significantNativeTokenWei
				? ranked.slice(0, 2)
				: ranked;
		const seen = new Set<string>();
		const completed = await Promise.allSettled(
			selected.map(async (quote) => {
				// Shared across cycles. Hold the slot through downstream processing
				// so completed builds cannot flood simulation or proposal submission.
				if (this.active >= this.config.binanceQuoteConcurrency) {
					await new Promise<void>((resolve) => this.waiting.push(resolve));
				} else this.active++;
				try {
					let swapTx: Awaited<ReturnType<BinanceClient["buildSwap"]>>;
					try {
						swapTx = await this.client.buildSwap(
							quote.quoteId,
							order.sellToken,
							order.buyToken,
							order.remainingSell,
							this.trampoline,
							slippageBps,
						);
					} catch {
						return; // One failed build must not suppress another alternative.
					}
					if (BigInt(swapTx.minReceiveAmount) < order.scaledLimitBuy) return;
					const key = `${quote.approveTarget.toLowerCase()}:${swapTx.to.toLowerCase()}:${swapTx.value}:${swapTx.data.toLowerCase()}:${swapTx.minReceiveAmount}`;
					if (seen.has(key)) return;
					seen.add(key);

					// approveTarget is the contract that pulls sellTokens during the swap.
					const interactions: ProviderRoute["interactions"] = [
						{
							target: order.sellToken,
							value: 0n,
							callData: encodeFunctionData({
								abi: erc20Abi,
								functionName: "approve",
								args: [quote.approveTarget, maxUint256],
							}),
						},
					];

					const minBuyAmount = BigInt(swapTx.minReceiveAmount);

					interactions.push({
						target: swapTx.to,
						value: BigInt(swapTx.value || "0"),
						callData: swapTx.data,
					});

					if (this.buyTokenSweep) {
						interactions.push(
							...encodeBuyTokenSweep(
								this.buyTokenSweep,
								order.buyToken,
								this.trampoline,
								this.settlement,
							),
						);
					} else {
						// Without sweeping, only the guaranteed minimum leaves the trampoline.
						interactions.push({
							target: order.buyToken,
							value: 0n,
							callData: encodeFunctionData({
								abi: erc20Abi,
								functionName: "transfer",
								args: [this.settlement, minBuyAmount],
							}),
						});
					}

					await onRoute({
						expectedBuyAmount: BigInt(quote.toTokenAmount),
						quoteBuyAmount: minBuyAmount,
						minBuyAmount,
						interactions,
					});
				} finally {
					const next = this.waiting.shift();
					if (next) next();
					else this.active--;
				}
			}),
		);
		// Drain sibling pipelines before releasing this order after a downstream error.
		const failed = completed.find((result) => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
	}
}

/** Polls Binance and submits routes through the shared proposal pipeline. */
export class BinanceSubsolver {
	private readonly runner: ReturnType<typeof createPollingSubsolver>;

	constructor(
		config: Config,
		orderbook: Pick<OrderbookClient, "solvableOrders">,
		byos: ByosClient,
		binanceClient: BinanceClient,
		readonly trampoline: Address,
		domain: ReturnType<typeof byosDomain>,
		signFn: (params: unknown) => Promise<`0x${string}`>,
		logger: pino.Logger,
		budget: RequestBudget,
		orderFilter: OrderFilter,
		bidRoute: RouteBidder,
		buyTokenSweep?: BuyTokenSweep,
	) {
		if (config.shouldSweepBuyTokens && !buyTokenSweep) {
			throw new Error("Buy-token sweeping requires a resolved Weiroll executor");
		}
		const provider = new BinanceProvider(
			binanceClient,
			trampoline,
			config.gpv2Settlement,
			config,
			config.shouldSweepBuyTokens ? buyTokenSweep : undefined,
		);
		this.runner = createPollingSubsolver({
			config: { ...config, quoteConcurrency: config.binanceQuoteConcurrency },
			orderbook,
			byos,
			provider,
			domain,
			signFn,
			logger,
			budget,
			orderFilter,
			bidRoute,
		});
	}

	synchronize(now: bigint): Promise<boolean> {
		return this.runner.synchronize(now);
	}

	pollOnce(now: bigint): Promise<void> {
		return this.runner.pollOnce(now);
	}
}
