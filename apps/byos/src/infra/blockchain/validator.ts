import type { SettlementWrapper } from "@byos/common";
import { flashLoanWrapper, OrderKind, TrampolineAbi, TrampolineFactoryAbi } from "@byos/common";
import type { Logger } from "pino";
import type { Address, Hex, PublicClient } from "viem";
import { decodeErrorResult, decodeEventLog, numberToHex, parseAbi } from "viem";
import { bsc } from "viem/chains";
import { availableCollateral, penaltyCap, perProposalCL } from "../../domain/collateral.js";
import { checkEnvelope, checkProposalSlippage } from "../../domain/order.js";
import { effectiveBuyAmount, type Proposal } from "../../domain/proposal.js";
import {
	type Candidate,
	ESCROW_GAS_ESTIMATION,
	effectiveGas,
	estimateGas,
	scaledToFill,
	scoreProposal,
	surplusToken,
} from "../../domain/scoring.js";
import type { SimulationFailureParams, ValidateProposal, Verdict } from "../../domain/validator.js";
import { getAuctionState } from "../auction-state.js";
import { logValidationUnavailable } from "../validation-log.js";
import {
	normalizeCallTrace,
	parseEstimatedGas,
	shouldFallbackToCallTracer,
} from "./call-tracer.js";
import { createBatchedEscrowBalanceReader, type EscrowValidator } from "./escrow.js";
import { DEFAULT_FLASH_LOAN_ROUTER } from "./flash-loan-router.js";
import { buildSimulation } from "./simulation.js";
import { simulationOrder } from "./simulation-order.js";

/**
 * Per-subsolver in-flight data needed for Gate 2 cumulative exposure check.
 * Includes submitted bids and reverted bids awaiting penalty pricing.
 * The candidate being validated is not yet in the DB; its exposure is added
 * by the validator itself after fetching this data.
 * `bufferBalance` is the sum of uncleared buffer_entries.nativeTokenAmount for
 * the subsolver, subtracted from effectiveBalance to get the adjusted balance.
 */
export type FetchInflightData = (subSolver: Address) => Promise<{
	proposals: {
		id: number;
		gasUsed: bigint | null;
		estimatedGas: bigint | null;
		sellAmountNative: bigint | null;
	}[];
	bufferBalance: bigint;
	penaltyBalance?: bigint;
}>;

function buildTenderlyUrl({
	chainId,
	blockNumber,
	from,
	to,
	calldata,
}: {
	chainId: number;
	blockNumber: bigint;
	from: string;
	to: string;
	calldata: string;
}): string {
	try {
		const params = new URLSearchParams({
			block: blockNumber.toString(),
			blockIndex: "0",
			from,
			gas: "8000000",
			gasPrice: "0",
			value: "0",
			contractAddress: to,
			network: chainId.toString(),
			rawFunctionInput: calldata,
		});
		return `https://dashboard.tenderly.co/simulator/new?${params.toString()}`;
	} catch {
		return "";
	}
}

/** ABI for the settlement contract's authenticator() view function. */
const settlementAuthenticatorAbi = [
	{
		type: "function",
		name: "authenticator",
		inputs: [],
		outputs: [{ name: "", type: "address" }],
		stateMutability: "view",
	},
] as const;

/** eth_simulateV1 call result shape returned by dRPC / Geth nodes. */
interface SimulateV1CallResult {
	returnData: Hex;
	logs: {
		address: Hex;
		topics: [Hex, ...Hex[]];
		data: Hex;
	}[];
	gasUsed: Hex;
	status: Hex;
	error?: { message: string; code: number; data: Hex };
}

/**
 * Converts SimulationStateOverride[] to the stateOverrides map format required
 * by eth_simulateV1's blockStateCalls entry: { [address]: { code?, stateDiff? } }.
 */
function toSimulateV1StateOverrides(
	overrides: ReturnType<typeof buildSimulation>["stateOverride"],
): Record<string, { code?: Hex; stateDiff?: Record<Hex, Hex> }> {
	const result: Record<string, { code?: Hex; stateDiff?: Record<Hex, Hex> }> = {};
	for (const { address, code, stateDiff } of overrides) {
		result[address] = { ...(code ? { code } : {}), ...(stateDiff ? { stateDiff } : {}) };
	}
	return result;
}

/**
 * Extracts a human-readable revert reason from raw revert bytes.
 * Handles Error(string), Panic(uint256), and errors in the Trampoline ABI.
 */
function extractRevertReasonFromHex(data: Hex | undefined): string | null {
	if (!data || data === "0x") return null;
	try {
		const decoded = decodeErrorResult({
			abi: [
				...TrampolineAbi,
				...parseAbi(["error Error(string message)", "error Panic(uint256 code)"]),
			],
			data,
		});
		if (decoded.errorName === "Error") return String(decoded.args[0]);
		return `${decoded.errorName}(${decoded.args?.map(String).join(", ") ?? ""})`;
	} catch {
		return null;
	}
}

/**
 * Reads revert data from a simulateV1 call result.
 * Most chains (Geth, OP-stack) put the ABI-encoded revert payload in error.data;
 * BNB puts it in returnData. Check error.data first, fall back to returnData.
 */
function revertDataFrom(call: SimulateV1CallResult): Hex | undefined {
	if (call.error?.data && call.error.data !== "0x") return call.error.data;
	if (call.returnData && call.returnData !== "0x") return call.returnData;
	return undefined;
}

/** Decode exactly one execution from the expected instance and signed proposal terms. */
function parseExecuted(
	logs: SimulateV1CallResult["logs"],
	trampoline: Address,
	proposal: Proposal,
): { delta: bigint; gasUsed: bigint } | null {
	const events = [];
	for (const log of logs) {
		if (log.address.toLowerCase() !== trampoline.toLowerCase()) continue;
		try {
			const decoded = decodeEventLog({
				abi: TrampolineAbi,
				topics: log.topics,
				data: log.data,
			});
			if (decoded.eventName === "Executed") events.push(decoded.args);
		} catch {
			// Ignore other events emitted by this instance.
		}
	}
	const [event] = events;
	if (
		!event ||
		events.length !== 1 ||
		event._orderUidHash.toLowerCase() !== proposal.orderUidHash.toLowerCase() ||
		event._floor !== proposal.minBuyAmount ||
		event._ceiling !== proposal.quoteBuyAmount ||
		proposal.gasLimit === null ||
		event._gasUsed <= 0n ||
		event._gasUsed > proposal.gasLimit
	)
		return null;
	return { delta: event._delta, gasUsed: event._gasUsed };
}

/** RPC headers use hex quantities; absent headers stay explicitly best-effort. */
function blockQuantity(value: unknown): bigint | undefined {
	return typeof value === "string" && /^0x[0-9a-f]+$/i.test(value) ? BigInt(value) : undefined;
}

export class SimulationValidator implements ValidateProposal {
	private trampolineCache = new Map<string, Address>();
	private authenticator: Address | null = null;

	constructor(
		private readonly publicClient: PublicClient,
		private readonly settlementAddress: Address,
		private readonly escrowAddress: Address,
		private readonly trampolineFactory: Address,
		private readonly minScore: bigint,
		private readonly maxSlippageBps: bigint,
		private readonly maxSlippageNative: bigint,
		private readonly collateralRatioBps: bigint,
		private readonly minCollateral: bigint,
		private readonly fetchInflightData: FetchInflightData,
		private readonly logger?: Logger,
		private readonly submitter?: Address,
		private readonly readEscrowBalance: (
			subSolver: Address,
		) => Promise<bigint> = createBatchedEscrowBalanceReader(publicClient, escrowAddress),
		private readonly flashLoanRouterAddress: Address = DEFAULT_FLASH_LOAN_ROUTER,
	) {}

	private async resolveTrampoline(subSolver: Address): Promise<Address | null> {
		const key = subSolver.toLowerCase();
		const cached = this.trampolineCache.get(key);
		if (cached) return cached;

		const trampoline = await this.publicClient.readContract({
			address: this.trampolineFactory,
			abi: TrampolineFactoryAbi,
			functionName: "addressOf",
			args: [subSolver],
		});

		// addressOf computes a CREATE2 address even when no contract exists.
		// Cache it only once deployment is present in finalized chain state.
		const code = await this.publicClient.getCode({ address: trampoline, blockTag: "finalized" });
		if (!code || code === "0x") return null;

		this.trampolineCache.set(key, trampoline);
		return trampoline;
	}

	private async resolveAuthenticator(): Promise<Address> {
		if (this.authenticator) return this.authenticator;

		const addr = await this.publicClient.readContract({
			address: this.settlementAddress,
			abi: settlementAuthenticatorAbi,
			functionName: "authenticator",
		});

		this.authenticator = addr;
		return addr;
	}

	private profitability(
		proposal: Proposal,
		record: import("../../domain/order.js").OrderRecord,
		gas: bigint,
		surplusPrice: bigint,
		gasPrice: bigint,
	): "ok" | "unprofitable" {
		const isSellOrder = record.order.kind === OrderKind.SELL;
		const gasCost = effectiveGas(gas) * gasPrice;

		const candidate: Candidate = {
			orderSell: record.order.sellAmount,
			orderBuy: record.order.buyAmount,
			proposalSell: proposal.sellAmount,
			proposalBuy: effectiveBuyAmount(proposal),
			isSellOrder,
			gasCost,
		};

		const scaled = scaledToFill(candidate, record.order.partiallyFillable);
		if (!scaled) return "unprofitable";

		// Score must strictly exceed minScore: a breakeven proposal (gas equal
		// to surplus, score 0) is rejected at the default minScore of 0.
		const score = scoreProposal(scaled, surplusPrice);
		if (score === null || score <= this.minScore) return "unprofitable";

		return "ok";
	}

	async validate(proposal: Proposal): Promise<Verdict | null> {
		// Historical signatures cannot authorize execution against this generation.
		if (proposal.gasLimit === null)
			return { kind: "reject", reason: "UnsupportedOrder", simulationRan: false };
		// Settle all independent reads immediately so early returns cannot leave
		// unhandled rejections. Simulation can proceed while these reads finish.
		const collateralReads = Promise.allSettled([
			this.fetchInflightData(proposal.subSolver),
			this.readEscrowBalance(proposal.subSolver),
		]);

		// Order data, prices, and gas price come from the auction state populated
		// by /solve. If absent the auction already closed — defer.
		const auctionState = await getAuctionState();
		if (!auctionState) {
			logValidationUnavailable(this.logger, proposal, "auction-state");
			return null;
		}

		const gasPrice = auctionState.gasPrice;

		const record = auctionState.orders.get(proposal.orderUid.toLowerCase());
		if (!record) {
			return { kind: "reject", reason: "OrderNotFound", simulationRan: false };
		}

		// Step 2: Check envelope validity
		const envelopeReason = checkEnvelope(record, proposal, this.publicClient.chain?.id);
		if (envelopeReason) {
			return { kind: "reject", reason: envelopeReason, simulationRan: false };
		}

		const sellTokenRefPrice = auctionState.prices.get(proposal.sellToken.toLowerCase());
		if (!sellTokenRefPrice || sellTokenRefPrice <= 0n) {
			return { kind: "reject", reason: "NativePriceUnavailable", simulationRan: false };
		}

		// Slippage gap check uses buy token price for sell orders. Buy orders skip
		// the check entirely so 0n is a safe sentinel.
		let nativePrice = 0n;
		if (record.order.kind === OrderKind.SELL) {
			const p = auctionState.prices.get(proposal.buyToken.toLowerCase());
			if (!p) return { kind: "reject", reason: "NativePriceUnavailable", simulationRan: false };
			nativePrice = p;
		}

		// Surplus token price for profitability gate.
		const surplusTkn = surplusToken(
			record.order.kind === OrderKind.SELL,
			record.order.sellToken,
			record.order.buyToken,
		);
		const surplusPrice = auctionState.prices.get(surplusTkn.toLowerCase());
		if (!surplusPrice)
			return { kind: "reject", reason: "NativePriceUnavailable", simulationRan: false };

		// Step 3: Gap check — reject if min/quote spread exceeds configured limits
		const slippageReason = checkProposalSlippage(
			record,
			proposal,
			nativePrice,
			this.maxSlippageBps,
			this.maxSlippageNative,
		);
		if (slippageReason) {
			return { kind: "reject", reason: slippageReason, simulationRan: false };
		}

		// Independent metadata reads start together so the shared viem client's
		// Multicall3 batch can combine them on a cold cache. Keep failure
		// classification per call: a trampoline revert is terminal, RPC errors defer.
		const [trampolineResult, authenticatorResult] = await Promise.allSettled([
			this.resolveTrampoline(proposal.subSolver),
			this.resolveAuthenticator(),
		]);
		if (trampolineResult.status === "rejected") {
			const error: unknown = trampolineResult.reason;
			if (isRevertError(error))
				return {
					kind: "simFailed",
					simulationRan: false,
					revertReason: extractRevertReasonFromThrown(error) ?? undefined,
				};
			logValidationUnavailable(this.logger, proposal, "trampoline-resolution", error);
			return null;
		}
		if (authenticatorResult.status === "rejected") {
			logValidationUnavailable(
				this.logger,
				proposal,
				"authenticator-resolution",
				authenticatorResult.reason,
			);
			return null;
		}
		const trampoline = trampolineResult.value;
		if (!trampoline)
			return { kind: "reject", reason: "TrampolineNotFinalized", simulationRan: false };
		const authenticator = authenticatorResult.value;

		// Every hinted order must use the resolved router, including its loan gas.
		const wrapper: SettlementWrapper | undefined = record.flashloanHint
			? flashLoanWrapper(record.flashloanHint, this.flashLoanRouterAddress)
			: undefined;

		// Step 6: Build simulation
		const sim = buildSimulation({
			settlement: this.settlementAddress,
			authenticator,
			escrow: this.escrowAddress,
			trampoline,
			order: simulationOrder(
				record.order,
				proposal.orderUid,
				this.publicClient.chain?.id,
				this.settlementAddress,
			),
			proposal: {
				orderUidHash: proposal.orderUidHash,
				sellToken: proposal.sellToken,
				buyToken: proposal.buyToken,
				sellAmount: proposal.sellAmount,
				minBuyAmount: proposal.minBuyAmount,
				quoteBuyAmount: proposal.quoteBuyAmount,
				gasLimit: proposal.gasLimit,
				validUntil: proposal.validUntil,
				nonce: proposal.nonce,
			},
			route: proposal.interactions,
			signature: proposal.signature,
			preInteractions: record.preInteractions,
			postInteractions: record.postInteractions,
			submitter: this.submitter,
			wrapper,
		});

		// Step 7: Dispatch eth_simulateV1
		let result: unknown;
		let blockNumber: bigint;
		let requestedTimestamp: bigint | undefined;
		const isBnb = this.publicClient.chain?.id === bsc.id;
		const stateOverrides = toSimulateV1StateOverrides(sim.stateOverride);
		const simulationStarted = performance.now();
		try {
			if (isBnb) {
				// BNB's RPC inherits the +12s eth_simulateV1 default. Choose a
				// near-current EVM time and pin its base state to the same header.
				const baseBlock = await this.publicClient.getBlock({ blockTag: "latest" });
				blockNumber = baseBlock.number;
				requestedTimestamp = baseBlock.timestamp + 1n;
			} else {
				// Preserve latest compatibility (notably Avalanche); use the
				// returned simulation header below to recover the actual parent.
				blockNumber = await this.publicClient.getBlockNumber({ cacheTime: 0 });
			}
		} catch (err) {
			logValidationUnavailable(
				this.logger,
				proposal,
				isBnb ? "eth_getBlockByNumber" : "eth_blockNumber",
				err,
			);
			return null;
		}
		let rpcMethod = "eth_simulateV1";
		try {
			const transaction = { from: sim.submitter, to: sim.to, data: sim.calldata };
			try {
				result = await this.publicClient.request(
					{
						method: "eth_simulateV1" as never,
						params: [
							{
								blockStateCalls: [
									{
										calls: [transaction],
										...(requestedTimestamp !== undefined
											? { blockOverrides: { time: numberToHex(requestedTimestamp) } }
											: {}),
										...(sim.stateOverride.length > 0 ? { stateOverrides } : {}),
									},
								],
							},
							isBnb ? numberToHex(blockNumber) : "latest",
						] as never,
					},
					{ retryCount: 0 },
				);
			} catch (err) {
				if (!shouldFallbackToCallTracer(err)) throw err;
				logValidationUnavailable(this.logger, proposal, rpcMethod, err);
				this.logger?.info(
					{ proposalId: proposal.id, auctionId: proposal.auctionId, method: "debug_traceCall" },
					"simulation fallback selected",
				);
				// Coreth can charge a floor proportional to the supplied gas limit.
				// Estimate first instead of tracing with the node's large default limit.
				rpcMethod = "eth_estimateGas";
				const gas = parseEstimatedGas(
					await this.publicClient.request(
						{
							method: "eth_estimateGas",
							params: (sim.stateOverride.length > 0
								? [transaction, "latest", stateOverrides]
								: [transaction, "latest"]) as never,
						},
						{ retryCount: 0 },
					),
				);
				rpcMethod = "debug_traceCall";
				const trace = await this.publicClient.request(
					{
						method: "debug_traceCall" as never,
						params: [
							{ ...transaction, gas },
							"latest",
							{
								tracer: "callTracer",
								tracerConfig: { withLog: true },
								timeout: "2s",
								...(sim.stateOverride.length > 0 ? { stateOverrides } : {}),
							},
						] as never,
					},
					{ retryCount: 0 },
				);
				result = [{ calls: [normalizeCallTrace(trace)] }];
			}
		} catch (err) {
			if (
				(rpcMethod === "eth_estimateGas" || rpcMethod === "debug_traceCall") &&
				isRevertError(err)
			) {
				// Estimation may reject before tracing a reverting settlement.
				result = [
					{
						calls: [
							{
								status: "0x0",
								gasUsed: "0x0",
								returnData: "0x",
								logs: [],
								error: {
									message: extractRevertReasonFromThrown(err) ?? "execution reverted",
									code: 3,
									data: "0x",
								},
							},
						],
					},
				];
			} else {
				logValidationUnavailable(this.logger, proposal, rpcMethod, err);
				return null; // transport error, defer
			}
		}
		this.logger?.debug(
			{
				proposalId: proposal.id,
				method: rpcMethod,
				elapsedMs: performance.now() - simulationStarted,
			},
			"validation simulation RPC finished",
		);

		const firstBlock = Array.isArray(result)
			? (
					result as {
						calls?: SimulateV1CallResult[];
						number?: Hex;
						timestamp?: Hex;
					}[]
				)[0]
			: undefined;
		if (!firstBlock || !Array.isArray(firstBlock.calls) || !firstBlock.calls[0]) {
			logValidationUnavailable(
				this.logger,
				proposal,
				"simulation-response",
				new Error("eth_simulateV1 unexpected response shape"),
			);
			return null;
		}
		const call = firstBlock.calls[0];

		// eth_simulateV1 returns a synthetic child block. Its parent is the state
		// actually used even when latest advanced after our preliminary head read.
		const simulatedNumber =
			rpcMethod === "eth_simulateV1"
				? (blockQuantity(firstBlock.number) ?? (isBnb ? blockNumber + 1n : undefined))
				: undefined;
		const simulatedTimestamp =
			rpcMethod === "eth_simulateV1"
				? (blockQuantity(firstBlock.timestamp) ?? requestedTimestamp)
				: undefined;
		const chainId = this.publicClient.chain?.id;
		const simulationFailureParams: SimulationFailureParams | undefined = chainId
			? {
					chainId,
					blockNumber: (simulatedNumber !== undefined
						? simulatedNumber - 1n
						: blockNumber
					).toString(),
					timestamp:
						simulatedTimestamp !== undefined
							? Number(simulatedTimestamp)
							: Math.floor(Date.now() / 1000),
					from: sim.submitter,
					to: sim.to,
					calldata: sim.calldata,
					stateOverrides,
				}
			: undefined;
		if (!simulationFailureParams) {
			this.logger?.warn(
				{ proposalId: proposal.id, orderUid: proposal.orderUid },
				"simulation diagnostics unavailable: RPC client has no chain ID",
			);
		}

		// Step 8: Handle revert
		if (call.status === "0x0") {
			const revertData = revertDataFrom(call);
			const revertReason =
				extractRevertReasonFromHex(revertData) ??
				revertData ??
				call.error?.message ??
				"execution reverted";

			if (this.logger) {
				const tenderlyUrl = simulationFailureParams
					? buildTenderlyUrl({
							chainId: simulationFailureParams.chainId,
							blockNumber: BigInt(simulationFailureParams.blockNumber),
							from: sim.submitter,
							to: sim.to,
							calldata: sim.calldata,
						})
					: "";
				const {
					calldata: _calldata,
					stateOverrides: _overrides,
					...logParams
				} = simulationFailureParams ?? {};
				this.logger.warn(
					{
						proposalId: proposal.id,
						orderUid: proposal.orderUid,
						revertReason,
						...logParams,
						tenderlyUrl,
					},
					"simulation revert",
				);
			}

			return { kind: "simFailed", simulationRan: true, simulationFailureParams, revertReason };
		}

		// Step 9: Parse Executed event — reject if missing
		const executed = parseExecuted(call.logs, trampoline, proposal);
		if (executed === null) {
			return { kind: "reject", reason: "SimulationMissingExecutedEvent", simulationRan: true };
		}

		const simulationBuyAmount = executed.delta;
		if (typeof call.gasUsed !== "string" || !/^0x[0-9a-f]+$/i.test(call.gasUsed)) {
			logValidationUnavailable(
				this.logger,
				proposal,
				"simulation-gas",
				new Error("Invalid simulation gas quantity"),
			);
			return null;
		}
		const gas = BigInt(call.gasUsed);
		const estimatedGas =
			proposal.gasLimit === null ? null : estimateGas(gas, executed.gasUsed, proposal.gasLimit);
		if (estimatedGas === null) {
			logValidationUnavailable(
				this.logger,
				proposal,
				"simulation-gas",
				new Error("Invalid simulation gas measurement"),
			);
			return null;
		}

		// Gate 2: cumulative collateral exposure check (CIP-87).
		//
		// Per-proposal penalty cap follows the deployment policy:
		//   penaltyCap(o) = min(collateralRatioBps / 10_000 × sellAmountNative, minCollateral)
		// minCollateral is the deployment absolute bound (ADR-0003).
		//
		// adjustedBalance = effectiveBalance − max(outstandingBufferBalance, 0)
		// Gate passes iff: adjustedBalance >= Σ (penaltyCap(o) + effectiveGas(estimatedGas) × gasPrice)
		//   summed over all active proposals for this subsolver, including this one.
		{
			const [inflightResult, balanceResult] = await collateralReads;
			if (inflightResult.status === "rejected") {
				logValidationUnavailable(this.logger, proposal, "inflight-data", inflightResult.reason);
			}
			if (balanceResult.status === "rejected") {
				logValidationUnavailable(this.logger, proposal, "collateral-balance", balanceResult.reason);
			}
			if (inflightResult.status === "rejected" || balanceResult.status === "rejected") return null;
			const inflightData = inflightResult.value;
			const escrowBalance = balanceResult.value;

			// Sum reserved bid exposure for this sub-solver.
			// The current candidate is not yet in the DB, so it is not included here.
			let siblingExposure = 0n;
			for (const p of inflightData.proposals) {
				const cap = penaltyCap(p.sellAmountNative, this.collateralRatioBps, this.minCollateral);
				// Historical in-flight bids retain their original reserve basis.
				const siblingGas =
					p.estimatedGas != null
						? effectiveGas(p.estimatedGas)
						: (p.gasUsed ?? ESCROW_GAS_ESTIMATION);
				siblingExposure += cap + siblingGas * gasPrice;
			}

			// Current proposal's contribution.
			const currentExposure =
				perProposalCL(
					proposal.sellAmount,
					sellTokenRefPrice,
					this.collateralRatioBps,
					this.minCollateral,
				) +
				effectiveGas(estimatedGas) * gasPrice;
			const adjustedBalance = availableCollateral(
				escrowBalance,
				inflightData.bufferBalance,
				inflightData.penaltyBalance ?? 0n,
			);
			if ((inflightData.penaltyBalance ?? 0n) > 0n && adjustedBalance < this.minCollateral)
				return { kind: "reject", reason: "InsufficientEscrow", simulationRan: true };
			if (siblingExposure + currentExposure > adjustedBalance) {
				return { kind: "reject", reason: "ExposureCapExceeded", simulationRan: true };
			}
		}

		// Step 10: Profitability gate (first validation only).
		// effectiveBuyAmount() inside profitability() uses simulationBuyAmount
		// once it is set on the proposal — we attach it here temporarily.
		const proposalWithSim: Proposal = { ...proposal, simulationBuyAmount };
		if (proposal.status === "submitted") {
			const profitResult = this.profitability(
				proposalWithSim,
				record,
				estimatedGas,
				surplusPrice,
				gasPrice,
			);
			if (profitResult === "unprofitable") {
				return { kind: "reject", reason: "Unprofitable", simulationRan: true };
			}
		}

		return {
			kind: "accept",
			simulation: {
				simulationParams: simulationFailureParams,
				gasUsed: gas,
				estimatedGas,
				trampoline,
				sellToken: record.order.sellToken,
				buyToken: record.order.buyToken,
				simulationBuyAmount,
				sellTokenRefPrice,
			},
		};
	}
}

/** Composes EscrowValidator (cheap, cached) + SimulationValidator (expensive, RPC). */
export class ProposalValidator implements ValidateProposal {
	constructor(
		private readonly escrow: EscrowValidator,
		private readonly simulation: SimulationValidator,
	) {}

	/** Clear the escrow balance cache at the start of each auction window. */
	beginAuction(): void {
		this.escrow.beginAuction();
		// Trampoline cache in simulation is persistent (no clearing)
	}

	/** Prefetch escrow balances for all known sub-solvers via multicall. */
	async prefetchBalances(addresses: Address[]): Promise<void> {
		await this.escrow.prefetchBalances(addresses);
	}

	cachedBalance(address: Address, revision: string): bigint | null {
		return this.escrow.cachedBalance(address, revision);
	}

	async validate(proposal: Proposal): Promise<Verdict | null> {
		// Historical signatures cannot authorize execution against this generation.
		if (proposal.gasLimit === null)
			return { kind: "reject", reason: "UnsupportedOrder", simulationRan: false };
		// Escrow first (cheap, cached)
		const escrowVerdict = await this.escrow.validate(proposal);
		if (escrowVerdict?.kind !== "accept") {
			return escrowVerdict;
		}

		// Simulation (expensive, RPC)
		return this.simulation.validate(proposal);
	}
}

/** Checks if an error is an EVM execution revert (RPC error code 3). */
function isRevertError(e: unknown): boolean {
	if (typeof e !== "object" || e === null) return false;
	const err = e as Record<string, unknown>;

	if ("code" in err && err.code === 3) return true;
	if ("name" in err && err.name === "ContractFunctionRevertedError") return true;
	if ("cause" in err && isRevertError(err.cause)) return true;

	return false;
}

/**
 * Extracts a revert reason from a thrown viem error (used for trampoline
 * resolution failures — not for eth_simulateV1 reverts).
 */
function extractRevertReasonFromThrown(e: unknown): string | null {
	if (typeof e !== "object" || e === null) return null;
	const err = e as Record<string, unknown>;

	if (err.name === "ContractFunctionRevertedError" && typeof err.reason === "string") {
		return err.reason;
	}

	if (
		err.code === 3 &&
		typeof err.data === "string" &&
		err.data.startsWith("0x") &&
		err.data !== "0x"
	) {
		return extractRevertReasonFromHex(err.data as Hex) ?? err.data;
	}

	if ("cause" in err) return extractRevertReasonFromThrown(err.cause);

	return null;
}
