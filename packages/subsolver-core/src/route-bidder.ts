import {
	buildSimulation,
	type CowOrder,
	normalizeCallTrace,
	OrderKind,
	parseEstimatedGas,
	type SettlementInteraction,
	SigningScheme,
	shouldFallbackToCallTracer,
	TrampolineAbi,
	TrampolineFactoryAbi,
} from "@byos/common";
import type { TypedDataDomain } from "viem";
import {
	type Address,
	concatHex,
	decodeErrorResult,
	decodeEventLog,
	type Hex,
	hashStruct,
	keccak256,
	numberToHex,
	type PublicClient,
	pad,
	parseAbi,
	stringToHex,
	zeroHash,
} from "viem";
import { randomNonce } from "./nonce.js";
import type { OrderbookOrder } from "./orderbook-client.js";
import { buildProposalFromRoute, type SignProposalData } from "./proposal.js";
import type { ProviderRoute } from "./provider.js";

export type RouteBidder = (
	order: OrderbookOrder,
	route: ProviderRoute,
	validUntil: bigint,
) => Promise<ProviderRoute | null>;

const orderTypes = {
	Order: [
		{ name: "sellToken", type: "address" },
		{ name: "buyToken", type: "address" },
		{ name: "receiver", type: "address" },
		{ name: "sellAmount", type: "uint256" },
		{ name: "buyAmount", type: "uint256" },
		{ name: "validTo", type: "uint32" },
		{ name: "appData", type: "bytes32" },
		{ name: "feeAmount", type: "uint256" },
		{ name: "kind", type: "string" },
		{ name: "partiallyFillable", type: "bool" },
		{ name: "sellTokenBalance", type: "string" },
		{ name: "buyTokenBalance", type: "string" },
	],
} as const;

/**
 * Synthetic trade for route measurement, not proof of user authorization or
 * remaining fillability. The original UID is retained in the signed proposal.
 * Only the synthetic UID is presigned. Token balances/allowances stay untouched.
 */
export function presignedSimulationOrder(
	order: OrderbookOrder,
	domainSeparator: Hex,
	settlement: Address,
) {
	if (!/^0x[0-9a-f]{112}$/i.test(order.uid)) throw new Error("Invalid order UID");
	const owner = `0x${order.uid.slice(66, 106)}` as Address;
	const trade: CowOrder = {
		sellToken: order.sellToken,
		buyToken: order.buyToken,
		receiver: owner,
		sellAmount: order.sellAmount,
		buyAmount: order.buyAmount,
		validTo: Number(BigInt(`0x${order.uid.slice(106)}`)),
		appData: zeroHash,
		feeAmount: 0n,
		kind: OrderKind.SELL,
		partiallyFillable: false,
		signingScheme: SigningScheme.PreSign,
		signature: owner,
	};
	const structHash = hashStruct({
		types: orderTypes,
		primaryType: "Order",
		data: { ...trade, sellTokenBalance: "erc20", buyTokenBalance: "erc20" },
	});
	const digest = keccak256(concatHex(["0x1901", domainSeparator, structHash]));
	const uid = concatHex([digest, owner, numberToHex(trade.validTo, { size: 4 })]);
	// GPv2Signing.preSignature is mapping(bytes => uint256) at slot 0.
	// Dynamic bytes keys are concatenated unpadded with the 32-byte mapping slot.
	const slot = keccak256(concatHex([uid, pad("0x00", { size: 32 })]));
	const value = keccak256(stringToHex("GPv2Signing.Scheme.PreSign"));
	return { order: trade, uid, override: { address: settlement, stateDiff: { [slot]: value } } };
}

interface BidderConfig {
	client: PublicClient;
	chainId: number;
	settlement: Address;
	trampoline: Address;
	factory: Address;
	domain: TypedDataDomain;
	signFn: SignProposalData;
	logger: { debug(obj: object, message: string): void; warn(obj: object, message: string): void };
	/** Shared across overlapping cycles; not multiplied by quote concurrency. */
	concurrency?: number;
}

/** Resolve fixed metadata once, before serving auctions. */
export async function createRouteBidder(config: BidderConfig): Promise<RouteBidder> {
	const { client, settlement, trampoline } = config;
	const [escrow, authenticator, domainSeparator] = await Promise.all([
		client.readContract({
			address: config.factory,
			abi: TrampolineFactoryAbi,
			functionName: "ESCROW",
		}),
		client.readContract({
			address: settlement,
			abi: parseAbi(["function authenticator() view returns (address)"]),
			functionName: "authenticator",
		}),
		client.readContract({
			address: settlement,
			abi: parseAbi(["function domainSeparator() view returns (bytes32)"]),
			functionName: "domainSeparator",
		}),
	]);
	const concurrency = config.concurrency ?? 4;
	if (!Number.isInteger(concurrency) || concurrency < 1)
		throw new Error("Invalid simulation concurrency");
	let finalized = false;
	let active = 0;
	const waiting: (() => void)[] = [];
	return async (order, route, validUntil) => {
		if (active >= concurrency) await new Promise<void>((resolve) => waiting.push(resolve));
		else active++;
		try {
			// Opaque wrappers and flash loans need their real outer execution path.
			if (order.requiresWrapper) return null;
			if (validUntil <= BigInt(Math.floor(Date.now() / 1000))) return null;
			if (!finalized) {
				const code = await client.getCode({ address: trampoline, blockTag: "finalized" });
				if (!code || code === "0x") throw new Error("Trampoline deployment is not finalized");
				finalized = true;
			}
			const synthetic = presignedSimulationOrder(order, domainSeparator, settlement);
			const proposal = await buildProposalFromRoute(
				order,
				{ ...route, gasLimit: 5_000_000n },
				validUntil,
				randomNonce(),
				config.domain,
				config.signFn,
			);
			if (!proposal) return null;
			const sim = buildSimulation({
				settlement,
				authenticator,
				escrow,
				trampoline,
				order: synthetic.order,
				proposal: { ...proposal, orderUidHash: keccak256(order.uid) },
				route: route.interactions,
				signature: proposal.signature,
				preInteractions: order.preInteractions ?? [],
				postInteractions: order.postInteractions ?? [],
			});
			const overrides = Object.fromEntries(
				[...sim.stateOverride, synthetic.override].map(({ address, ...value }) => [address, value]),
			);
			const transaction = { from: sim.submitter, to: sim.to, data: sim.calldata };
			const isBnb = config.chainId === 56;
			const block = isBnb ? await client.getBlock({ blockTag: "latest" }) : undefined;
			let call: {
				status: Hex;
				gasUsed?: Hex;
				logs: { address: Hex; topics: [Hex, ...Hex[]]; data: Hex }[];
				returnData?: Hex;
				error?: { message?: string; data?: Hex };
			};
			try {
				const result: unknown = await client.request(
					{
						method: "eth_simulateV1" as never,
						params: [
							{
								blockStateCalls: [
									{
										calls: [transaction],
										stateOverrides: overrides,
										...(block
											? { blockOverrides: { time: numberToHex(block.timestamp + 1n) } }
											: {}),
									},
								],
							},
							block ? numberToHex(block.number) : "latest",
						] as never,
					},
					{ retryCount: 0 },
				);
				const response = Array.isArray(result)
					? (result as { calls?: (typeof call)[] }[])[0]?.calls?.[0]
					: undefined;
				if (!response || !Array.isArray(response.logs))
					throw new Error("Malformed simulation response");
				call = response;
			} catch (error) {
				if (!shouldFallbackToCallTracer(error)) throw error;
				const gas = parseEstimatedGas(
					await client.request(
						{ method: "eth_estimateGas", params: [transaction, "latest", overrides] as never },
						{ retryCount: 0 },
					),
				);
				call = normalizeCallTrace(
					await client.request(
						{
							method: "debug_traceCall" as never,
							params: [
								{ ...transaction, gas },
								"latest",
								{
									tracer: "callTracer",
									tracerConfig: { withLog: true },
									timeout: "2s",
									stateOverrides: overrides,
								},
							] as never,
						},
						{ retryCount: 0 },
					),
				);
			}
			if (call.status !== "0x1") {
				const data =
					call.error?.data && call.error.data !== "0x" ? call.error.data : call.returnData;
				let reason = call.error?.message ?? "Route simulation reverted";
				if (data && data !== "0x") {
					try {
						const decoded = decodeErrorResult({
							abi: [...TrampolineAbi, ...parseAbi(["error Error(string message)"])],
							data,
						});
						reason = `${decoded.errorName}(${decoded.args?.map(String).join(", ") ?? ""})`;
					} catch {
						reason = data;
					}
				}
				throw new Error(reason);
			}
			let delivered: bigint | undefined;
			let executeGasUsed: bigint | undefined;
			let matchingEvents = 0;
			for (const log of call.logs) {
				if (log.address.toLowerCase() !== trampoline.toLowerCase()) continue;
				try {
					const event = decodeEventLog({
						abi: TrampolineAbi,
						eventName: "Executed",
						topics: log.topics,
						data: log.data,
					});
					if (
						event.args._orderUidHash !== keccak256(order.uid) ||
						event.args._floor !== proposal.minBuyAmount ||
						event.args._ceiling !== proposal.quoteBuyAmount
					)
						continue;
					delivered = event.args._delta;
					executeGasUsed = event.args._gasUsed;
					matchingEvents++;
				} catch {
					/* Other events cannot supply delivery. */
				}
			}
			if (
				matchingEvents !== 1 ||
				delivered === undefined ||
				delivered < route.minBuyAmount ||
				executeGasUsed === undefined ||
				executeGasUsed <= 0n ||
				executeGasUsed > proposal.gasLimit
			)
				throw new Error("Missing valid Executed delivery");
			// The event reports the exact pre-refund measurement checked by the contract.
			// Add 10% execution headroom, rounding up; settlement gas has a different scope.
			const quote =
				delivered > route.quoteBuyAmount
					? route.quoteBuyAmount + (delivered - route.quoteBuyAmount) / 2n
					: delivered;
			if (quote < order.buyAmount) return null;
			config.logger.debug(
				{
					orderUid: order.uid,
					initialQuote: route.quoteBuyAmount.toString(),
					delivered: delivered.toString(),
					quote: quote.toString(),
				},
				"simulated route bid",
			);
			return {
				...route,
				minBuyAmount: quote,
				quoteBuyAmount: quote,
				gasLimit: (executeGasUsed * 11n + 9n) / 10n,
			};
		} catch (error) {
			config.logger.warn({ orderUid: order.uid, err: error }, "route simulation failed");
			return null;
		} finally {
			const next = waiting.shift();
			if (next) next();
			else active--;
		}
	};
}

/** Retain execution context while discovery strips signature data. */
export function simulationContext(order: {
	preInteractions?: { target: string; value: string; callData: string }[];
	postInteractions?: { target: string; value: string; callData: string }[];
	flashloanHint?: unknown;
	wrappers?: unknown[];
}) {
	const interactions = (items: typeof order.preInteractions): SettlementInteraction[] | undefined =>
		items?.map((item) => ({
			target: item.target as Address,
			value: BigInt(item.value),
			callData: item.callData as Hex,
		}));
	return {
		...(order.preInteractions ? { preInteractions: interactions(order.preInteractions) } : {}),
		...(order.postInteractions ? { postInteractions: interactions(order.postInteractions) } : {}),
		...(order.flashloanHint || order.wrappers?.length ? { requiresWrapper: true } : {}),
	};
}
