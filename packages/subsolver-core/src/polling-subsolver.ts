import type { TypedDataDomain } from "viem";
import { type ByosClient, ByosRateLimitError } from "./byos-client.js";
import { randomNonce } from "./nonce.js";
import type { OrderFilter } from "./order-filter.js";
import type { OrderbookClient, OrderbookOrder } from "./orderbook-client.js";
import { prioritizeCandidates } from "./polling.js";
import { buildProposalFromRoute, type SignProposalData } from "./proposal.js";
import { type RouteProvider, streamQuotes } from "./provider.js";
import type { RequestBudget } from "./request-budget.js";
import type { RouteBidder } from "./route-bidder.js";

interface PollingSubsolverOptions {
	config: {
		chainId: number;
		proposalRefreshIntervalSeconds: number;
		proposalTtlSeconds: number;
		quoteConcurrency: number;
		significantNativeTokenWei?: bigint;
	};
	orderbook: Pick<OrderbookClient, "solvableOrders">;
	byos: ByosClient;
	provider: RouteProvider;
	domain: TypedDataDomain;
	signFn: SignProposalData;
	logger: {
		debug: (fields: object, message: string) => void;
		error: (fields: object, message: string) => void;
		info: (fields: object, message: string) => void;
		warn: (fields: object, message: string) => void;
	};
	budget: RequestBudget;
	orderFilter: OrderFilter;
	bidRoute: RouteBidder;
}

interface LiveProposal {
	validUntil: bigint;
	lastSubmitted: bigint;
}

/** Runs discovery, streaming quotes, local simulation and BYOS submission for a provider. */
export function createPollingSubsolver({
	config,
	orderbook,
	byos,
	provider,
	domain,
	signFn,
	logger,
	budget,
	orderFilter,
	bidRoute,
}: PollingSubsolverOptions) {
	const refreshInterval = BigInt(config.proposalRefreshIntervalSeconds);
	const proposalTtl = BigInt(config.proposalTtlSeconds);
	const inFlight = new Set<string>();
	let live = new Map<string, LiveProposal>();
	let nextSynchronizationAt = 0n;
	let retryAtMs = 0;
	let synchronizing: Promise<boolean> | null = null;

	function handleByosError(error: unknown, message: string, orderUid?: string): void {
		if (error instanceof ByosRateLimitError) {
			retryAtMs = Date.now() + error.retryAfterMs;
			logger.warn({ retryAfterMs: error.retryAfterMs, orderUid }, "BYOS rate limited sub-solver");
			return;
		}
		logger.warn({ err: error, orderUid }, message);
	}

	async function readProposalState(now: bigint): Promise<boolean> {
		if (!budget.consumeRead()) return false;
		try {
			const next = new Map<string, LiveProposal>();
			for (const proposal of await byos.proposals()) {
				if (byos.isTerminal(proposal.status) || proposal.validUntil < now) continue;
				const uid = proposal.orderUid.toLowerCase();
				const previous = next.get(uid);
				if (!previous || proposal.validUntil > previous.validUntil) {
					next.set(uid, { validUntil: proposal.validUntil, lastSubmitted: now });
				}
			}
			live = next;
			return true;
		} catch (error) {
			handleByosError(error, "failed to synchronize BYOS proposal state");
			return false;
		} finally {
			nextSynchronizationAt = now + refreshInterval;
		}
	}

	function synchronize(now: bigint): Promise<boolean> {
		synchronizing ??= readProposalState(now).finally(() => {
			synchronizing = null;
		});
		return synchronizing;
	}

	async function pollOnce(now: bigint): Promise<void> {
		let orders: OrderbookOrder[];
		try {
			orders = orderFilter.filter(await orderbook.solvableOrders());
		} catch (error) {
			logger.error({ err: error }, "failed to fetch solvable orders");
			return;
		}
		if (Date.now() < retryAtMs) return;
		if (now >= nextSynchronizationAt) await synchronize(now);
		for (const [uid, proposal] of live) {
			if (proposal.validUntil < now) live.delete(uid);
		}
		const candidates = orders.filter((order) => {
			const uid = order.uid.toLowerCase();
			const proposal = live.get(uid);
			return !inFlight.has(uid) && (!proposal || now - proposal.lastSubmitted >= refreshInterval);
		});
		logger.debug(
			{ provider: provider.name, total: orders.length, candidates: candidates.length },
			"filtered solvable sell orders",
		);
		if (candidates.length > 0) await submitRoutes(candidates, now);
	}

	async function submitRoutes(orders: readonly OrderbookOrder[], now: bigint): Promise<void> {
		const byUid = new Map(orders.map((order) => [order.uid.toLowerCase(), order]));
		const candidates = prioritizeCandidates(
			orders.map((order) => ({
				...order,
				chainId: config.chainId,
				executedSellAmount: order.fullSellAmount - order.sellAmount,
			})),
			(uid) => live.has(uid.toLowerCase()),
		).map(({ candidate }) => candidate);
		const uids = candidates.map(({ uid }) => uid.toLowerCase());
		for (const uid of uids) inFlight.add(uid);
		let routesFound = 0;
		let noRoute = 0;
		let errors = 0;
		let stopped = false;
		try {
			await streamQuotes(
				provider,
				candidates,
				async ({ order: candidate, route, error }) => {
					const uid = candidate.uid.toLowerCase();
					const order = byUid.get(uid);
					if (!order) return;
					if (error) {
						logger.warn({ provider: provider.name, err: error, orderUid: uid }, "quote failed");
						errors++;
						return;
					}
					if (!route) {
						noRoute++;
						return;
					}
					routesFound++;
					if (stopped || Date.now() < retryAtMs) return;
					const simulationOrder = {
						...order,
						sellAmount: candidate.remainingSell,
						buyAmount: candidate.scaledLimitBuy,
					};
					const quotedAt = BigInt(Math.floor(Date.now() / 1000));
					const expiresAt = quotedAt + proposalTtl;
					const validUntil =
						route.validUntil !== undefined && route.validUntil < expiresAt
							? route.validUntil
							: expiresAt;
					if (validUntil <= quotedAt) return;
					const bid = await bidRoute(simulationOrder, route, validUntil);
					if (
						!bid ||
						stopped ||
						Date.now() < retryAtMs ||
						(route.validUntil !== undefined && Date.now() >= Number(validUntil) * 1000)
					)
						return;
					if (!budget.consumeSubmission()) {
						stopped = true;
						logger.info({ provider: provider.name }, "BYOS submission budget reserved for reads");
						return;
					}
					try {
						const proposal = await buildProposalFromRoute(
							simulationOrder,
							bid,
							validUntil,
							randomNonce(),
							domain,
							signFn,
						);
						if (!proposal) return;
						if (route.validUntil !== undefined && Date.now() >= Number(validUntil) * 1000) return;
						const id = await byos.submit(proposal);
						live.set(uid, { validUntil, lastSubmitted: now });
						logger.info({ provider: provider.name, id, orderUid: uid }, "proposal submitted");
					} catch (error) {
						handleByosError(error, "proposal submission failed", uid);
						if (error instanceof ByosRateLimitError) stopped = true;
					}
				},
				config.quoteConcurrency,
				config.significantNativeTokenWei,
			);
		} finally {
			for (const uid of uids) inFlight.delete(uid);
		}
		logger.info(
			{ provider: provider.name, routesFound, noRoute, errors, total: candidates.length },
			"poll cycle complete",
		);
	}

	return { pollOnce, synchronize };
}
