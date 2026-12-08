import type { byosDomain } from "@byos/common";
import {
	type ByosClient,
	ByosRateLimitError,
	buildProposalFromRoute,
	type FyndProvider,
	type OrderbookOrder,
	type OrderFilter,
	prioritizeCandidates,
	type RequestBudget,
	type RouteBidder,
	randomNonce,
	streamQuotes,
} from "@byos/subsolver-core";
import { FyndError } from "@kayibal/fynd-client";
import type pino from "pino";
import type { Hex } from "viem";
import type { Config } from "./config.js";

/** Per-order refresh cooldown; individual alternatives remain owned by BYOS. */
interface Live {
	validUntil: bigint;
	lastSubmitted: bigint;
}

type Orderbook = Pick<import("@byos/subsolver-core").OrderbookClient, "solvableOrders">;

/** Polls Fynd and submits routes while keeping proposal state within the BYOS request budget. */
export class FyndSubsolver {
	private live = new Map<string, Live>();
	private hasSynchronized = true;
	private nextSynchronizationAt = 0n;
	private retryAtMs = 0;
	/** Orders an overlapping cycle is still quoting or submitting. */
	private readonly inFlight = new Set<string>();
	private synchronizing: Promise<boolean> | null = null;

	constructor(
		private readonly config: Config,
		private readonly orderbook: Orderbook,
		private readonly byos: ByosClient,
		private readonly fynd: FyndProvider,
		private readonly domain: ReturnType<typeof byosDomain>,
		private readonly signFn: (params: unknown) => Promise<Hex>,
		private readonly logger: pino.Logger,
		private readonly budget: RequestBudget,
		private readonly orderFilter: OrderFilter,
		private readonly bidRoute: RouteBidder,
	) {}

	/** Refreshes proposal state; overlapping cycles share one in-progress read. */
	synchronize(now: bigint): Promise<boolean> {
		this.synchronizing ??= this.readProposalState(now).finally(() => {
			this.synchronizing = null;
		});
		return this.synchronizing;
	}

	private async readProposalState(now: bigint): Promise<boolean> {
		if (!this.budget.consumeRead()) return false;
		try {
			const next = new Map<string, Live>();
			for (const proposal of await this.byos.proposals()) {
				if (this.byos.isTerminal(proposal.status) || proposal.validUntil < now) continue;
				const uid = proposal.orderUid.toLowerCase();
				const previous = next.get(uid);
				next.set(uid, {
					validUntil:
						previous && previous.validUntil > proposal.validUntil
							? previous.validUntil
							: proposal.validUntil,
					lastSubmitted: now,
				});
			}
			this.live = next;
			this.hasSynchronized = true;
			this.nextSynchronizationAt = now + BigInt(this.config.proposalRefreshIntervalSeconds);
			return true;
		} catch (error) {
			if (this.hasSynchronized) {
				this.nextSynchronizationAt = now + BigInt(this.config.proposalRefreshIntervalSeconds);
			}
			this.handleByosError(error, "failed to synchronize BYOS proposal state");
			return false;
		}
	}

	async pollOnce(now: bigint): Promise<void> {
		let orders: OrderbookOrder[];
		try {
			const raw = await this.orderbook.solvableOrders();
			orders = this.orderFilter.filter(raw);
		} catch (error) {
			this.logger.error({ err: error }, "failed to fetch solvable orders");
			return;
		}
		if (Date.now() < this.retryAtMs) return;
		if (!this.hasSynchronized) {
			if (!(await this.synchronize(now))) return;
		} else if (now >= this.nextSynchronizationAt) {
			await this.synchronize(now);
		}
		for (const [uid, live] of this.live) if (live.validUntil < now) this.live.delete(uid);

		this.logger.debug(
			{ count: orders.length, liveProposals: this.live.size },
			"fetched solvable sell orders",
		);
		const candidates = orders.filter((order) => {
			const live = this.live.get(order.uid.toLowerCase());
			return (
				!this.inFlight.has(order.uid.toLowerCase()) &&
				(!live || now - live.lastSubmitted >= BigInt(this.config.proposalRefreshIntervalSeconds))
			);
		});
		this.logger.debug(
			{ total: orders.length, candidates: candidates.length },
			"filtered candidates (excluding recently submitted)",
		);
		if (candidates.length === 0) return;
		try {
			if (!(await this.fynd.ready())) {
				this.logger.warn("Fynd sidecar is not ready; skipping this polling cycle");
				return;
			}
		} catch (error) {
			this.logger.warn({ err: error }, "Fynd sidecar health check failed");
			return;
		}
		await this.submitRoutes(candidates, now);
	}

	private async submitRoutes(orders: readonly OrderbookOrder[], now: bigint): Promise<void> {
		const byUid = new Map(orders.map((order) => [order.uid.toLowerCase(), order]));
		const candidates = prioritizeCandidates(
			orders.map((order) => ({
				...order,
				chainId: this.config.chainId,
				executedSellAmount: order.fullSellAmount - order.sellAmount,
			})),
			(uid) => this.live.has(uid.toLowerCase()),
		).map((ranked) => ranked.candidate);
		this.logger.debug({ count: candidates.length }, "sending candidates to Fynd for quoting");
		const uids = candidates.map((candidate) => candidate.uid.toLowerCase());
		for (const uid of uids) this.inFlight.add(uid);
		let routesFound = 0;
		let noRoute = 0;
		let errors = 0;
		let stopped = false;
		try {
			await streamQuotes(
				this.fynd,
				candidates,
				async (result) => {
					const order = byUid.get(result.order.uid.toLowerCase());
					if (!order) return;
					if (result.error) {
						this.logQuoteError(result.error, order.uid);
						errors++;
						return;
					}
					if (!result.route) {
						noRoute++;
						return;
					}
					routesFound++;
					this.logger.debug(
						{
							orderUid: order.uid,
							sellToken: order.sellToken,
							buyToken: order.buyToken,
							remainingSell: result.order.remainingSell.toString(),
							scaledLimitBuy: result.order.scaledLimitBuy.toString(),
							minBuyAmount: result.route.minBuyAmount.toString(),
							quoteBuyAmount: result.route.quoteBuyAmount.toString(),
							gasLimit: (result.route.gasLimit ?? 5_000_000n).toString(),
							interactions: result.route.interactions.length,
						},
						"Fynd route found",
					);
					if (stopped || Date.now() < this.retryAtMs) return;
					const validUntil =
						BigInt(Math.floor(Date.now() / 1000)) + BigInt(this.config.proposalTtlSeconds);
					const bid = await this.bidRoute(
						{
							...order,
							sellAmount: result.order.remainingSell,
							buyAmount: result.order.scaledLimitBuy,
						},
						result.route,
						validUntil,
					);
					if (!bid || stopped || Date.now() < this.retryAtMs) return;
					if (!this.budget.consumeSubmission()) {
						stopped = true;
						this.logger.info("BYOS submission budget reserved for proposal state reads");
						return;
					}
					try {
						const proposal = await buildProposalFromRoute(
							{
								...order,
								sellAmount: result.order.remainingSell,
								buyAmount: result.order.scaledLimitBuy,
							},
							bid,
							validUntil,
							randomNonce(),
							this.domain,
							this.signFn,
						);
						if (!proposal) {
							this.logger.debug(
								{
									orderUid: order.uid,
									minBuyAmount: result.route.minBuyAmount.toString(),
									scaledLimitBuy: result.order.scaledLimitBuy.toString(),
								},
								"proposal rejected by buildProposalFromRoute (minBuyAmount < scaledLimitBuy or buy-order kind)",
							);
							return;
						}
						this.logger.debug(
							{
								orderUid: proposal.orderUid,
								sellToken: proposal.sellToken,
								buyToken: proposal.buyToken,
								sellAmount: proposal.sellAmount.toString(),
								minBuyAmount: proposal.minBuyAmount.toString(),
								quoteBuyAmount: proposal.quoteBuyAmount.toString(),
								gasLimit: proposal.gasLimit.toString(),
								validUntil: proposal.validUntil.toString(),
								nonce: proposal.nonce.toString(),
								interactions: proposal.interactions.length,
							},
							"submitting proposal to BYOS",
						);
						const id = await this.byos.submit(proposal);
						this.live.set(order.uid.toLowerCase(), { validUntil, lastSubmitted: now });
						this.logger.info({ id, orderUid: order.uid }, "Fynd proposal submitted");
					} catch (error) {
						this.handleByosError(error, "Fynd proposal submission failed", order.uid);
						if (error instanceof ByosRateLimitError) stopped = true;
					}
				},
				this.config.fyndQuoteConcurrency,
				this.config.significantNativeTokenWei,
			);
		} finally {
			for (const uid of uids) this.inFlight.delete(uid);
		}
		this.logger.info(
			{ routesFound, noRoute, errors, total: candidates.length },
			"poll cycle complete",
		);
	}

	private logQuoteError(error: unknown, orderUid: Hex): void {
		if (
			error instanceof FyndError &&
			(error.code === "NO_ROUTE_FOUND" || error.code === "INSUFFICIENT_LIQUIDITY")
		) {
			this.logger.debug({ code: error.code, orderUid }, "Fynd has no usable route");
			return;
		}
		if (error instanceof FyndError && error.isRetryable()) {
			this.logger.warn({ err: error, code: error.code, orderUid }, "Fynd transient quote error");
			return;
		}
		this.logger.warn({ err: error, orderUid }, "Fynd quote failed");
	}

	private handleByosError(error: unknown, message: string, orderUid?: Hex): void {
		if (error instanceof ByosRateLimitError) {
			this.retryAtMs = Date.now() + error.retryAfterMs;
			this.logger.warn(
				{ retryAfterMs: error.retryAfterMs, orderUid },
				"BYOS rate limited Fynd subsolver",
			);
			return;
		}
		this.logger.warn({ err: error, orderUid }, message);
	}
}
