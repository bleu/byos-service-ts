import {
	BUY_ETH_ADDRESS,
	type CowOrder,
	encodeSettle,
	FlashLoanRouterAbi,
	GPv2SettlementAbi,
	OrderKind,
	OrderStatus,
	SigningScheme,
	TrampolineAbi,
} from "@byos/common";
import pino, { type Logger } from "pino";
import {
	type Address,
	decodeFunctionData,
	encodeAbiParameters,
	encodeErrorResult,
	encodeEventTopics,
	getAddress,
	type Hex,
	HttpRequestError,
	keccak256,
	numberToHex,
	type PublicClient,
} from "viem";
import { afterEach, describe, expect, it } from "vitest";
import type { OrderRecord } from "../../../domain/order.js";
import type { Proposal } from "../../../domain/proposal.js";
import { auctionOrderSchema } from "../../api/types.js";
import {
	_clearLocalAuctionState,
	_patchLocalGasPrice,
	_setLocalAuctionState,
	auctionOrderToRecord,
} from "../../auction-state.js";
import { DUMMY_SUBMITTER } from "../simulation.js";
import { SimulationValidator } from "../validator.js";
import bnbCollateralSwap from "./fixtures/bnb-aave-collateral-swap.json" with { type: "json" };
import { nativeBuyAuctionOrder } from "./fixtures/native-buy-order.js";

const SETTLEMENT = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41";
const ESCROW = "0x1111111111111111111111111111111111111234";
const TRAMPOLINE_FACTORY = "0x2222222222222222222222222222222222221234";
const AUTHENTICATOR = "0x3333333333333333333333333333333333331234";
const TRAMPOLINE = "0x4444444444444444444444444444444444441234";
const ETHER = 10n ** 18n;

// ── Simulated-log helpers ────────────────────────────────────────────────────

/** Matches SimulateV1CallResult in validator.ts. */
interface SimulateV1Log {
	address: Hex;
	topics: [Hex, ...Hex[]];
	data: Hex;
}

interface SimulateV1CallResult {
	returnData: Hex;
	logs: SimulateV1Log[];
	gasUsed: Hex;
	status: Hex;
	error?: { message: string; code: number; data: Hex };
}

/** Encodes a Trampoline Executed event log for the given trampoline and delta. */
function buildExecutedLog(
	trampoline: Address,
	orderUidHash: Hex,
	delta: bigint,
	proposal = submittedProposal(),
	executeGas = 100_000n,
): SimulateV1Log {
	const topics = encodeEventTopics({
		abi: TrampolineAbi,
		eventName: "Executed",
		args: { _orderUidHash: orderUidHash },
	}) as [Hex, Hex];

	const data = encodeAbiParameters(
		[{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
		[delta, proposal.minBuyAmount, proposal.quoteBuyAmount, executeGas],
	);

	return { address: trampoline as Hex, topics, data };
}

/** Builds a successful simulateV1 call result with a single Executed log. */
function simulateSuccess(
	delta: bigint,
	orderUidHash: Hex,
	gasUsed = 100_000n,
	proposal = submittedProposal(),
	executeGas = 100_000n,
): SimulateV1CallResult {
	return {
		status: "0x1",
		gasUsed: `0x${gasUsed.toString(16)}`,
		returnData: "0x",
		logs: [buildExecutedLog(TRAMPOLINE, orderUidHash, delta, proposal, executeGas)],
	};
}

/** Builds a failed simulateV1 call result (revert). */
function simulateRevert(returnData: Hex = "0x"): SimulateV1CallResult {
	return {
		status: "0x0",
		gasUsed: "0x0",
		returnData,
		logs: [],
	};
}

// ── Test fixtures ────────────────────────────────────────────────────────────

function sampleOrder(overrides?: Partial<CowOrder>): CowOrder {
	return {
		sellToken: "0xB1F1ee126e9c96231Cc3d3fAD7C08b4cf873b1f1",
		buyToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
		receiver: "0xd2e80D60aff5377587E49FF32c9bad639d6f68Bc",
		sellAmount: 1_000_000n,
		buyAmount: 990_000n,
		validTo: 1_700_000_000,
		appData: "0x0000000000000000000000000000000000000000000000000000000000000000",
		feeAmount: 0n,
		kind: OrderKind.SELL,
		partiallyFillable: false,
		signingScheme: SigningScheme.Eip712,
		signature: `0x${"ab".repeat(65)}`,
		...overrides,
	};
}

function sampleRecord(order: CowOrder): OrderRecord {
	return {
		order,
		preInteractions: [],
		postInteractions: [],
		erc20Balances: true,
		status: OrderStatus.OPEN,
	};
}

function submittedProposal(): Proposal {
	return {
		id: 1,
		subSolver: "0xe05fcC23807536bEe418f142D19fa0d21BB0cfF7",
		orderUid: `0x${"ab".repeat(56)}`,
		orderUidHash: `0x${"cc".repeat(32)}`,
		sellAmount: 1_000_000n,
		minBuyAmount: 990_000n,
		quoteBuyAmount: 990_000n,
		gasLimit: 1_000_000n,
		sellToken: "0xB1F1ee126e9c96231Cc3d3fAD7C08b4cf873b1f1",
		buyToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
		interactions: [],
		interactionsHash: `0x${"dd".repeat(32)}`,
		validUntil: 1_700_000_000n,
		nonce: 1n,
		signature: `0x${"ee".repeat(65)}`,
		status: "submitted",
		rejectionReason: null,
		gasUsed: null,
		estimatedGas: null,
		// A pre-populated address must still pass finalized deployment resolution.
		trampoline: TRAMPOLINE,
		settlementTxHash: null,
		penaltyTxHash: null,
		simulationFailureParams: null,
		simulationBuyAmount: null,
		createdAt: new Date(0),
		statusChangedAt: new Date(0),
		sellTokenRefPrice: null,
		buyTokenRefPrice: null,
		surplusTokenRefPrice: null,
		auctionGasPrice: null,
		clearingPrices: null,
		auctionId: null,
	};
}

/**
 * Populates the in-memory auction state used by SimulationValidator.
 * By default prices all tokens at 1:1 (ETHER). Pass `prices` to override.
 */
function setupAuctionState(record: OrderRecord, prices?: Map<string, bigint>): void {
	const proposal = submittedProposal();
	const defaultPrices = new Map([
		[proposal.sellToken.toLowerCase(), ETHER],
		[proposal.buyToken.toLowerCase(), ETHER],
	]);
	_setLocalAuctionState({
		auctionId: 1,
		orders: new Map([[proposal.orderUid.toLowerCase(), record]]),
		prices: prices ?? defaultPrices,
		gasPrice: 0n,
	});
}

afterEach(() => _clearLocalAuctionState());

// ── Fake RPC node ────────────────────────────────────────────────────────────

interface FakeNode {
	client: PublicClient;
	counts: { addressOf: number; simulateV1: number };
	codeCalls: Array<{ address: Address; blockTag: string }>;
	simulateCalls: Array<unknown>;
	traceCalls: Array<unknown>;
	estimateCalls: Array<unknown>;
}

/**
 * Fake RPC node for eth_simulateV1-based validation.
 * By default returns a successful simulation with a fixed Executed log
 * (delta = quoteBuyAmount of submittedProposal). Override `simulateV1` to
 * inject custom results or errors.
 */
function fakeNode(opts?: {
	proposal?: Proposal;
	chainId?: number;
	finalizedCode?: () => Promise<Hex | undefined>;
	simulateV1?: () => Promise<SimulateV1CallResult>;
	baseBlock?: () => Promise<{ number: bigint; timestamp: bigint; hash: Hex }>;
	simulationHeader?: { number: Hex; timestamp: Hex; parentHash: Hex };
	traceCall?: () => Promise<unknown>;
	estimateGas?: () => Promise<unknown>;
	addressOf?: () => Promise<string>;
	authenticator?: () => Promise<string>;
	/** Default Executed._delta (defaults to submittedProposal().quoteBuyAmount). */
	delta?: bigint;
}): FakeNode {
	const counts = { addressOf: 0, simulateV1: 0 };
	const codeCalls: FakeNode["codeCalls"] = [];
	const simulateCalls: Array<unknown> = [];
	const traceCalls: Array<unknown> = [];
	const estimateCalls: Array<unknown> = [];
	const defaultDelta = opts?.delta ?? submittedProposal().quoteBuyAmount;

	const client = {
		chain: opts?.chainId === undefined ? undefined : { id: opts.chainId },
		readContract: async (args: { functionName: string }) => {
			if (args.functionName === "addressOf") {
				counts.addressOf += 1;
				return opts?.addressOf ? await opts.addressOf() : TRAMPOLINE;
			}
			if (args.functionName === "authenticator" && opts?.authenticator) return opts.authenticator();
			return AUTHENTICATOR;
		},
		multicall: async ({ contracts }: { contracts: unknown[] }) =>
			contracts.map(() => ({ status: "success", result: 10n ** 30n })),
		getCode: async (args: { address: Address; blockTag: string }) => {
			codeCalls.push(args);
			return opts?.finalizedCode ? opts.finalizedCode() : "0x6000";
		},
		getBlockNumber: async () => 1_000n,
		getBlock: async () =>
			opts?.baseBlock
				? opts.baseBlock()
				: {
						number: 1_000n,
						timestamp: 1_700_000_000n,
						hash: `0x${"12".repeat(32)}`,
					},
		request: async (args: unknown) => {
			const typed = args as { method: string; params: unknown[] };
			if (typed.method === "eth_simulateV1") {
				counts.simulateV1 += 1;
				simulateCalls.push(args);
				const result = opts?.simulateV1
					? await opts.simulateV1()
					: simulateSuccess(
							defaultDelta,
							(opts?.proposal ?? submittedProposal()).orderUidHash as Hex,
							100_000n,
							opts?.proposal,
						);
				return [{ ...opts?.simulationHeader, calls: [result] }];
			}
			if (typed.method === "eth_estimateGas") {
				estimateCalls.push(args);
				return opts?.estimateGas ? opts.estimateGas() : "0x30d40";
			}
			if (typed.method === "debug_traceCall") {
				traceCalls.push(args);
				return opts?.traceCall
					? opts.traceCall()
					: {
							type: "CALL",
							gasUsed: "0x186a0",
							output: "0x",
							calls: [
								{
									type: "CALL",
									gasUsed: "0x100",
									logs: [
										buildExecutedLog(
											TRAMPOLINE,
											(opts?.proposal ?? submittedProposal()).orderUidHash,
											defaultDelta,
											opts?.proposal,
										),
									],
								},
							],
						};
			}
			throw new Error(`unexpected RPC method: ${typed.method}`);
		},
	} as unknown as PublicClient;

	return { client, counts, codeCalls, simulateCalls, traceCalls, estimateCalls };
}

// ── Validator factories ──────────────────────────────────────────────────────

/**
 * Creates a SimulationValidator with the given node.
 * maxSlippageBps/maxSlippageNative default to effectively unlimited so
 * existing tests are unaffected by the gap check.
 */
function validatorAt(
	node: FakeNode,
	gasPrice = 0n,
	minScore = 0n,
	maxSlippageBps = 10_000n, // 100% — effectively disabled
	maxSlippageNative = 10n ** 36n, // astronomically large — effectively disabled
	_minCollateral = 10n ** 16n,
	flashLoanRouter?: Address,
	submitter?: Address,
	logger?: Logger,
): SimulationValidator {
	// Gas price lives in auction state. Patch the local state so tests that
	// pass a non-zero gasPrice still exercise the profitability gate.
	_patchLocalGasPrice(gasPrice);
	return new SimulationValidator(
		node.client,
		SETTLEMENT,
		ESCROW,
		TRAMPOLINE_FACTORY,
		minScore,
		maxSlippageBps,
		maxSlippageNative,
		0n, // collateralRatioBps = 0 → Gate 2 exposure is 0, always passes
		0n, // minCollateral = 0 → penaltyCap = 0
		async () => ({ proposals: [], bufferBalance: 0n }), // fetchInflightData: no siblings
		logger,
		submitter,
		undefined,
		flashLoanRouter,
	);
}

/** Convenience: sets up auction state for `record` then returns a validator with a given minScore. */
function validatorWith(record: OrderRecord, minScore: bigint): SimulationValidator {
	setupAuctionState(record);
	return validatorAt(fakeNode(), 0n, minScore);
}

// ── Profitability gate ───────────────────────────────────────────────────────

describe("SimulationValidator native-buy settlement", () => {
	it("uses signed native tokens only in simulation and keeps wrapped tokens for scoring and results", async () => {
		const record = auctionOrderToRecord(nativeBuyAuctionOrder);
		const proposal: Proposal = {
			...submittedProposal(),
			orderUid: nativeBuyAuctionOrder.uid,
			sellToken: record.order.sellToken,
			buyToken: record.order.buyToken,
			sellAmount: record.order.sellAmount,
			minBuyAmount: record.order.buyAmount,
			quoteBuyAmount: (record.order.buyAmount * 102n) / 100n,
			gasLimit: 1_000_000n,
		};
		_setLocalAuctionState({
			auctionId: 1,
			orders: new Map([[proposal.orderUid, record]]),
			prices: new Map([
				[proposal.sellToken.toLowerCase(), ETHER],
				[proposal.buyToken.toLowerCase(), ETHER],
			]),
			gasPrice: 0n,
		});
		const node = fakeNode({ chainId: 56, delta: proposal.quoteBuyAmount, proposal });
		const verdict = await validatorAt(node).validate(proposal);
		expect(verdict).toMatchObject({
			kind: "accept",
			simulation: { buyToken: record.order.buyToken },
		});
		const request = node.simulateCalls[0] as {
			params: [{ blockStateCalls: [{ calls: [{ data: Hex }] }] }];
		};
		const decoded = decodeFunctionData({
			abi: GPv2SettlementAbi,
			data: request.params[0].blockStateCalls[0].calls[0].data,
		});
		expect(decoded.args[0][1]!.toLowerCase()).toBe(BUY_ETH_ADDRESS.toLowerCase());
		expect(decoded.args[2][0]!.signature).toBe(record.order.signature);
		expect(decoded.args[3][1]).toHaveLength(3);
		expect(decoded.args[3][1][2]!.target.toLowerCase()).toBe(proposal.buyToken.toLowerCase());
		expect(record.order.buyToken.toLowerCase()).toBe(nativeBuyAuctionOrder.buyToken.toLowerCase());
	});
});

describe("SimulationValidator profitability gate", () => {
	it("zero-surplus first simulation rejects as unprofitable", async () => {
		// Order limit equal to the proposal's buy amount: zero surplus. With a
		// zero gas price the score is exactly 0, which must NOT exceed the
		// default minScore of 0 — score must be strictly greater.
		const proposal = submittedProposal();
		const record = sampleRecord(sampleOrder({ buyAmount: proposal.quoteBuyAmount }));

		const verdict = await validatorWith(record, 0n).validate(proposal);

		expect(verdict).toEqual({ kind: "reject", simulationRan: true, reason: "Unprofitable" });
	});

	it("score exactly at a nonzero minScore rejects", async () => {
		// Surplus of 10_000 atoms priced 1:1 scores exactly 10_000.
		const proposal = submittedProposal();
		const record = sampleRecord(sampleOrder({ buyAmount: proposal.quoteBuyAmount - 10_000n }));

		const verdict = await validatorWith(record, 10_000n).validate(proposal);

		expect(verdict).toEqual({ kind: "reject", simulationRan: true, reason: "Unprofitable" });
	});

	it("score above minScore accepts", async () => {
		const proposal = submittedProposal();
		const record = sampleRecord(sampleOrder({ buyAmount: proposal.quoteBuyAmount - 10_000n }));

		const verdict = await validatorWith(record, 0n).validate(proposal);

		expect(verdict).toMatchObject({ kind: "accept" });
	});
});

// ── eth_simulateV1 dispatch ──────────────────────────────────────────────────

describe("SimulationValidator", () => {
	it("simulation dispatches full settle calldata via eth_simulateV1", async () => {
		const proposal = submittedProposal();
		const record = sampleRecord(sampleOrder({ buyAmount: proposal.quoteBuyAmount - 10_000n }));
		const node = fakeNode();
		setupAuctionState(record);

		const verdict = await validatorAt(node).validate(proposal);
		expect(verdict).toMatchObject({
			kind: "accept",
			simulation: {
				gasUsed: 100_000n,
				estimatedGas: 1_000_000n,
				trampoline: proposal.trampoline,
				sellToken: record.order.sellToken,
				buyToken: record.order.buyToken,
			},
		});

		expect(node.simulateCalls).toHaveLength(1);
		const args = node.simulateCalls[0] as {
			method: string;
			params: [Record<string, unknown>, string];
		};
		expect(args.method).toBe("eth_simulateV1");
		expect(args.params[1]).toBe("latest");

		const blockStateCall = (
			args.params[0] as {
				blockStateCalls: Array<{
					calls: Array<{ from: string; to: string; data: string }>;
					stateOverrides: Record<string, { code?: string; stateDiff?: Record<string, string> }>;
				}>;
			}
		).blockStateCalls[0]!;

		// Verify call envelope
		const call = blockStateCall.calls[0]!;
		expect(call.from).toBe(DUMMY_SUBMITTER);
		expect(call.to).toBe(SETTLEMENT);
		expect(call.data).toBe(
			encodeSettle(
				record.order,
				{
					orderUidHash: proposal.orderUidHash,
					sellToken: proposal.sellToken,
					buyToken: proposal.buyToken,
					sellAmount: proposal.sellAmount,
					minBuyAmount: proposal.minBuyAmount,
					quoteBuyAmount: proposal.quoteBuyAmount,
					gasLimit: proposal.gasLimit!,
					validUntil: proposal.validUntil,
					nonce: proposal.nonce,
				},
				proposal.trampoline as Address,
				proposal.interactions,
				proposal.signature,
				record.preInteractions,
				record.postInteractions,
			),
		);

		// Verify state overrides: AnyoneAuthenticator at authenticator, SUBMITTER_ROLE at escrow
		const overrides = blockStateCall.stateOverrides ?? {};
		expect(overrides[AUTHENTICATOR]?.code).toMatch(/^0x6080/);
		const escrowStateDiff = overrides[ESCROW]?.stateDiff ?? {};
		const slots = Object.keys(escrowStateDiff);
		expect(slots).toHaveLength(1);
		expect(escrowStateDiff[slots[0] as Hex]).toMatch(/0*1$/);
	});

	it("accept verdict includes simulationBuyAmount from Executed event", async () => {
		const proposal = submittedProposal();
		const delta = proposal.quoteBuyAmount + 5_000n; // delta > quote → effectiveBuyAmount = quote
		const record = sampleRecord(sampleOrder({ buyAmount: proposal.quoteBuyAmount - 10_000n }));
		const node = fakeNode({ delta });
		setupAuctionState(record);

		const verdict = await validatorAt(node).validate(proposal);

		expect(verdict).toMatchObject({
			kind: "accept",
			simulation: { simulationBuyAmount: delta },
		});
	});

	it("missing Executed event rejects with SimulationMissingExecutedEvent", async () => {
		const proposal = submittedProposal();
		const record = sampleRecord(sampleOrder({ buyAmount: proposal.quoteBuyAmount - 10_000n }));
		const node = fakeNode({
			simulateV1: async () => ({
				status: "0x1",
				gasUsed: "0x186a0",
				returnData: "0x",
				logs: [], // no Executed event
			}),
		});
		setupAuctionState(record);

		const verdict = await validatorAt(node).validate(proposal);

		expect(verdict).toEqual({
			kind: "reject",
			simulationRan: true,
			reason: "SimulationMissingExecutedEvent",
		});
	});

	it("buy order gate prices the sell token", async () => {
		// A buy order around the same proposal: exact buy amount (the envelope
		// requirement), sell limit above the proposal's so the pair carries
		// surplus — in the sell token. Only the sell token is priced: if the
		// gate wrongly priced the buy token it would reject as NativePriceUnavailable.
		const proposal = submittedProposal();
		const order = sampleOrder({
			kind: OrderKind.BUY,
			buyAmount: proposal.quoteBuyAmount,
			sellAmount: proposal.sellAmount + 100_000n,
		});
		// Only sell token is priced — buy token intentionally absent.
		// Buy orders skip the slippage check so buy token price is never needed.
		const prices = new Map([[order.sellToken.toLowerCase(), ETHER]]);
		_setLocalAuctionState({
			auctionId: 1,
			orders: new Map([[proposal.orderUid.toLowerCase(), sampleRecord(order)]]),
			prices,
			gasPrice: 0n,
		});

		const verdict = await validatorAt(fakeNode()).validate(proposal);
		expect(verdict).toMatchObject({ kind: "accept" });
	});

	it("submitted proposal is rejected when unprofitable", async () => {
		// 1 gwei: the simulated 100k gas costs ~1.3e14 wei, dwarfing the
		// 10_000-wei surplus at parity pricing — the score is deeply negative.
		const gasPrice = 1_000_000_000n;
		const submitted = submittedProposal();
		const record = sampleRecord(sampleOrder({ buyAmount: submitted.quoteBuyAmount - 10_000n }));
		setupAuctionState(record);

		const first = await validatorAt(fakeNode(), gasPrice).validate(submitted);
		expect(first).toEqual({ kind: "reject", simulationRan: true, reason: "Unprofitable" });
	});

	it("missing native price rejects with NativePriceUnavailable", async () => {
		// For sell orders the buy token price is needed for the slippage check.
		// If it is absent the validator rejects — prices come from auction state
		// and are expected to be present for all included tokens.
		const record = sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount }));
		const sellToken = submittedProposal().sellToken.toLowerCase();
		// buyToken intentionally absent from prices
		setupAuctionState(record, new Map([[sellToken, ETHER]]));

		const verdict = await validatorAt(fakeNode()).validate(submittedProposal());
		expect(verdict).toEqual({
			kind: "reject",
			simulationRan: false,
			reason: "NativePriceUnavailable",
		});
	});

	it("unknown order rejects proposal", async () => {
		// Auction state exists but the order UID is not in it.
		_setLocalAuctionState({
			auctionId: 1,
			orders: new Map(), // empty — no matching UID
			prices: new Map([
				[submittedProposal().sellToken.toLowerCase(), ETHER],
				[submittedProposal().buyToken.toLowerCase(), ETHER],
			]),
			gasPrice: 0n,
		});

		const verdict = await validatorAt(fakeNode()).validate(submittedProposal());
		expect(verdict).toEqual({ kind: "reject", simulationRan: false, reason: "OrderNotFound" });
	});

	it("no active auction defers judgment", async () => {
		// When there is no auction state the validator defers so the proposal
		// can be cleaned up by abandonAuctionProposals once the window closes.
		_clearLocalAuctionState();

		const verdict = await validatorAt(fakeNode()).validate(submittedProposal());
		expect(verdict).toBeNull();
	});

	it("out of envelope order rejects proposal", async () => {
		const record = {
			...sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount - 10_000n })),
			erc20Balances: false,
		};
		setupAuctionState(record);

		const verdict = await validatorAt(fakeNode()).validate(submittedProposal());
		expect(verdict).toEqual({ kind: "reject", simulationRan: false, reason: "UnsupportedOrder" });
	});

	it("avoids BNB's implicit +12s price-provider failure and saves the requested EVM time", async () => {
		// Captured December 1 proposal 227697: identical historical calldata failed
		// at base+12s and succeeded at base+1s. Model that time-sensitive boundary.
		const base = {
			number: 136_706_484n,
			timestamp: 1_796_083_216n,
			hash: "0x8adc3bc62799c26c0b1c97d0b42804390fbfdb87fb4b6c2f0a2244796213152d" as Hex,
		};
		const priceProviderError = encodeErrorResult({
			abi: [{ type: "error", name: "PriceProviderFailed", inputs: [{ type: "bytes" }] }],
			errorName: "PriceProviderFailed",
			args: ["0x9a0423af"],
		});
		const node = fakeNode({
			chainId: 56,
			baseBlock: async () => base,
			simulateV1: async () => {
				const request = node.simulateCalls[0] as {
					params: [{ blockStateCalls: [{ blockOverrides?: { time: Hex } }] }];
				};
				const time = request.params[0].blockStateCalls[0].blockOverrides?.time;
				const evmTime = time ? BigInt(time) : base.timestamp + 12n;
				return evmTime > base.timestamp + 1n
					? simulateRevert(priceProviderError)
					: simulateSuccess(submittedProposal().quoteBuyAmount, submittedProposal().orderUidHash);
			},
		});
		setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 980_000n })));
		const verdict = await validatorAt(node).validate(submittedProposal());
		expect(verdict).toMatchObject({
			kind: "accept",
			simulation: {
				simulationParams: {
					blockNumber: base.number.toString(),
					timestamp: Number(base.timestamp + 1n),
				},
			},
		});
		expect(verdict?.kind === "accept" ? verdict.simulation?.simulationParams : undefined).toEqual({
			chainId: 56,
			blockNumber: base.number.toString(),
			timestamp: Number(base.timestamp + 1n),
			from: expect.any(String),
			to: SETTLEMENT,
			calldata: expect.any(String),
			stateOverrides: expect.any(Object),
		});
		expect(node.simulateCalls[0]).toMatchObject({
			params: [
				{ blockStateCalls: [{ blockOverrides: { time: numberToHex(base.timestamp + 1n) } }] },
				numberToHex(base.number),
			],
		});
	});

	it("retains the same pinned BNB block and EVM timestamp for a failed simulation", async () => {
		const node = fakeNode({ chainId: 56, simulateV1: async () => simulateRevert("0xdeadbeef") });
		setupAuctionState(sampleRecord(sampleOrder()));
		expect(await validatorAt(node).validate(submittedProposal())).toMatchObject({
			simulationRan: true,
			kind: "simFailed",
			simulationFailureParams: {
				blockNumber: "1000",
				timestamp: 1_700_000_001,
			},
		});
	});

	it("defers when the BNB base header cannot be read", async () => {
		const node = fakeNode({
			chainId: 56,
			baseBlock: async () => {
				throw new Error("unavailable");
			},
		});
		setupAuctionState(sampleRecord(sampleOrder()));
		expect(await validatorAt(node).validate(submittedProposal())).toBeNull();
		expect(node.simulateCalls).toEqual([]);
	});

	it.each([false, true])(
		"saves the returned block context when latest advances, failure=%s",
		async (failed) => {
			const node = fakeNode({
				chainId: 1,
				simulationHeader: {
					number: numberToHex(1_003n),
					timestamp: numberToHex(1_700_000_036n),
					parentHash: `0x${"34".repeat(32)}`,
				},
				...(failed ? { simulateV1: async () => simulateRevert() } : {}),
			});
			setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 980_000n })));
			const verdict = await validatorAt(node).validate(submittedProposal());
			const params =
				verdict?.kind === "accept"
					? verdict.simulation?.simulationParams
					: verdict?.kind === "simFailed"
						? verdict.simulationFailureParams
						: undefined;
			expect(params).toMatchObject({
				blockNumber: "1002",
				timestamp: 1_700_000_036,
			});
			expect((node.simulateCalls[0] as { params: unknown[] }).params[1]).toBe("latest");
		},
	);

	it.each([false, true])("uses latest and retains replay metadata, failure=%s", async (failed) => {
		const node = fakeNode({
			chainId: 1,
			...(failed ? { simulateV1: async () => simulateRevert() } : {}),
		});
		setupAuctionState(
			sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount - 10_000n })),
		);
		const verdict = await validatorAt(node).validate(submittedProposal());
		const params =
			verdict?.kind === "accept"
				? verdict.simulation?.simulationParams
				: verdict?.kind === "simFailed"
					? verdict.simulationFailureParams
					: undefined;
		const request = node.simulateCalls[0] as {
			params: [
				{
					blockStateCalls: [
						{ calls: [{ from: string; to: string; data: string }]; stateOverrides: unknown },
					];
				},
				string,
			];
		};
		const block = request.params[0].blockStateCalls[0];
		expect(params).toEqual({
			chainId: 1,
			blockNumber: "1000",
			timestamp: expect.any(Number),
			from: block.calls[0].from,
			to: block.calls[0].to,
			calldata: block.calls[0].data,
			stateOverrides: block.stateOverrides,
		});
		expect(request.params[1]).toBe("latest");
		expect(Object.keys(params?.stateOverrides ?? {})).toHaveLength(2);
	});

	it.each(["simulation", "trampoline", "authenticator"] as const)(
		"logs the underlying %s RPC failure with proposal context",
		async (stage) => {
			const lines: string[] = [];
			const logger = pino(
				{ level: "warn" },
				{
					write: (line) => {
						lines.push(line);
					},
				},
			);
			const fail = async (): Promise<never> => {
				throw { code: 429, message: "rate limit exceeded" };
			};
			const node = fakeNode({
				simulateV1: stage === "simulation" ? fail : undefined,
				addressOf: stage === "trampoline" ? fail : undefined,
				authenticator: stage === "authenticator" ? fail : undefined,
			});
			setupAuctionState(sampleRecord(sampleOrder()));
			const proposal = { ...submittedProposal(), trampoline: null, auctionId: 1 };
			const validator = validatorAt(
				node,
				0n,
				0n,
				10_000n,
				10n ** 36n,
				0n,
				undefined,
				undefined,
				logger,
			);

			expect(await validator.validate(proposal)).toBeNull();
			expect(lines.map((line) => JSON.parse(line))).toContainEqual(
				expect.objectContaining({
					level: 40,
					proposalId: proposal.id,
					auctionId: 1,
					orderUid: proposal.orderUid,
					subSolver: proposal.subSolver,
					stage: stage === "simulation" ? "eth_simulateV1" : `${stage}-resolution`,
					error: expect.objectContaining({ code: 429, message: "rate limit exceeded" }),
				}),
			);
		},
	);

	it("simulation transport error defers judgment", async () => {
		const node = fakeNode({
			simulateV1: async () => {
				throw new Error("connection refused");
			},
		});
		const record = sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount }));
		setupAuctionState(record);

		const verdict = await validatorAt(node).validate(submittedProposal());
		expect(verdict).toBeNull();
	});

	it("simulation revert (status 0x0) marks the simulation failed", async () => {
		const node = fakeNode({
			simulateV1: async () => simulateRevert(),
		});
		const record = sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount }));
		setupAuctionState(record);

		const verdict = await validatorAt(node).validate(submittedProposal());
		expect(verdict).toMatchObject({ simulationRan: true, kind: "simFailed" });
	});

	it.each([
		[
			`0x08c379a0${encodeAbiParameters([{ type: "string" }], ["Pancake: TRANSFER_FAILED"]).slice(2)}`,
			"Pancake: TRANSFER_FAILED",
		],
		[`0x4e487b71${encodeAbiParameters([{ type: "uint256" }], [17n]).slice(2)}`, "Panic(17)"],
		[
			encodeErrorResult({
				abi: TrampolineAbi,
				errorName: "Trampoline_FloorNotMet",
				args: [1n, 2n],
			}),
			"Trampoline_FloorNotMet(1, 2)",
		],
		["0xdeadbeef", "0xdeadbeef"],
	])("decodes Solidity revert data %s", async (data, expected) => {
		const node = fakeNode({ simulateV1: async () => simulateRevert(data as Hex) });
		setupAuctionState(sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount })));
		expect(await validatorAt(node).validate(submittedProposal())).toMatchObject({
			simulationRan: true,
			kind: "simFailed",
			revertReason: expected,
		});
	});

	it("preserves undecodable bytes from a thrown trampoline revert", async () => {
		const node = fakeNode({
			addressOf: async () => {
				throw { code: 3, data: "0xdeadbeef" };
			},
		});
		setupAuctionState(sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount })));
		expect(
			await validatorAt(node).validate({ ...submittedProposal(), trampoline: null }),
		).toMatchObject({
			simulationRan: false,
			kind: "simFailed",
			revertReason: "0xdeadbeef",
		});
	});

	it.each(["0xdeadbeef", "0x08c379a0", "0x08c379a000"])(
		"preserves undecodable revert data %s instead of the generic RPC message",
		async (data) => {
			const node = fakeNode({
				simulateV1: async () => ({
					...simulateRevert(data as Hex),
					error: { message: "execution reverted", code: 3, data: data as Hex },
				}),
			});
			setupAuctionState(
				sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount })),
			);
			expect(await validatorAt(node).validate(submittedProposal())).toMatchObject({
				simulationRan: true,
				kind: "simFailed",
				revertReason: data,
			});
		},
	);

	it("rate limit error defers rather than failing the simulation", async () => {
		const node = fakeNode({
			simulateV1: async () => {
				throw { code: 429, message: "rate limit exceeded" };
			},
		});
		const record = sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount }));
		setupAuctionState(record);

		const verdict = await validatorAt(node).validate(submittedProposal());
		expect(verdict).toBeNull();
	});

	it("trampoline is resolved once then served from the cache", async () => {
		const node = fakeNode();
		const record = sampleRecord(
			sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount - 10_000n }),
		);
		setupAuctionState(record);
		const validator = validatorAt(node);
		const proposal = { ...submittedProposal(), trampoline: null };

		await validator.validate(proposal);
		await validator.validate(proposal);

		expect(node.counts.addressOf).toBe(1);
	});

	it("trampoline transport error defers judgment", async () => {
		const node = fakeNode({
			addressOf: async () => {
				throw new Error("connection refused");
			},
		});
		const record = sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount }));
		setupAuctionState(record);
		const proposal = { ...submittedProposal(), trampoline: null };

		const verdict = await validatorAt(node).validate(proposal);
		expect(verdict).toBeNull();
	});

	it("trampoline revert marks the simulation failed", async () => {
		const node = fakeNode({
			addressOf: async () => {
				throw { code: 3, message: "execution reverted" };
			},
		});
		const record = sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount }));
		setupAuctionState(record);
		const proposal = { ...submittedProposal(), trampoline: null };

		const verdict = await validatorAt(node).validate(proposal);
		expect(verdict).toEqual({ simulationRan: false, kind: "simFailed" });
		expect(node.counts.simulateV1).toBe(0);
	});
});

// ── Gap check (checkProposalSlippage integration) ────────────────────────────

describe("SimulationValidator gap check", () => {
	/** Proposal with a gap between minBuyAmount and quoteBuyAmount. */
	function gappedProposal(minBuyAmount: bigint, quoteBuyAmount: bigint): Proposal {
		return { ...submittedProposal(), minBuyAmount, quoteBuyAmount };
	}

	function orderFor(quoteBuyAmount: bigint): OrderRecord {
		// order.buyAmount = minBuyAmount (order limit) ≤ minBuyAmount in the proposal
		return sampleRecord(sampleOrder({ buyAmount: quoteBuyAmount - 10_000n }));
	}

	it("rejects when bps cap is exceeded", async () => {
		// gap = 10_000, quoteBuyAmount = 990_000 → 10_000/990_000 ≈ 101 bps
		// max = 100 bps → reject
		const proposal = gappedProposal(980_000n, 990_000n);
		const record = orderFor(proposal.quoteBuyAmount);
		const node = fakeNode({ delta: proposal.quoteBuyAmount, proposal });
		setupAuctionState(record);

		const verdict = await validatorAt(
			node,
			0n,
			0n,
			100n, // 1% cap
			10n ** 36n,
		).validate(proposal);

		expect(verdict).toEqual({
			kind: "reject",
			simulationRan: false,
			reason: "ProposedSlippageOutrange",
		});
	});

	it("accepts when gap is exactly at the bps cap", async () => {
		// gap = 9_900, quoteBuyAmount = 990_000 → 9_900/990_000 = 100 bps exactly
		// 9_900 * 10_000 = 99_000_000 vs 990_000 * 100 = 99_000_000 → NOT strictly greater → pass
		const proposal = gappedProposal(980_100n, 990_000n);
		const record = orderFor(proposal.quoteBuyAmount);
		const node = fakeNode({ delta: proposal.quoteBuyAmount, proposal });
		setupAuctionState(record);

		const verdict = await validatorAt(
			node,
			0n,
			0n,
			100n, // 1% cap
			10n ** 36n,
		).validate(proposal);

		expect(verdict).toMatchObject({ kind: "accept" });
	});

	it("rejects when native cap is exceeded", async () => {
		// gap = 10_000, nativePrice = 1 ETHER (1:1), maxNative = 5_000 wei
		// gap * ETHER > 5_000 * ETHER → reject
		const proposal = gappedProposal(980_000n, 990_000n);
		const record = orderFor(proposal.quoteBuyAmount);
		const node = fakeNode({ delta: proposal.quoteBuyAmount, proposal });
		setupAuctionState(record);

		const verdict = await validatorAt(
			node,
			0n,
			0n,
			10_000n, // bps cap large enough to not trigger
			5_000n, // 5_000 wei native cap — gap of 10_000 atoms * 1 ETHER/atom > 5_000 * ETHER
		).validate(proposal);

		expect(verdict).toEqual({
			kind: "reject",
			simulationRan: false,
			reason: "ProposedSlippageOutrange",
		});
	});

	it("passes when gap is zero", async () => {
		// min == quote → no gap → always accepted regardless of limits
		const proposal = gappedProposal(990_000n, 990_000n);
		const record = orderFor(proposal.quoteBuyAmount);
		const node = fakeNode({ delta: proposal.quoteBuyAmount, proposal });
		setupAuctionState(record);

		const verdict = await validatorAt(
			node,
			0n,
			0n,
			0n, // zero cap — would reject any positive gap
			0n,
		).validate(proposal);

		expect(verdict).toMatchObject({ kind: "accept" });
	});

	it("buy orders skip the gap check regardless of min/quote spread", async () => {
		// Buy orders enforce minBuyAmount == quoteBuyAmount in checkEnvelope;
		// checkProposalSlippage returns null for BUY orders unconditionally.
		const buyOrder = sampleRecord(
			sampleOrder({
				kind: OrderKind.BUY,
				buyAmount: 990_000n,
				sellAmount: 1_100_000n, // sell limit above proposal — carries sell surplus
			}),
		);
		const proposal = submittedProposal(); // minBuyAmount == quoteBuyAmount == 990_000
		const node = fakeNode({ delta: proposal.quoteBuyAmount, proposal });
		// Only sell token is priced — buy orders don't need buy token price for slippage.
		_setLocalAuctionState({
			auctionId: 1,
			orders: new Map([[proposal.orderUid.toLowerCase(), buyOrder]]),
			prices: new Map([[buyOrder.order.sellToken.toLowerCase(), ETHER]]),
			gasPrice: 0n,
		});

		const verdict = await validatorAt(
			node,
			0n,
			0n,
			0n, // zero cap
			0n,
		).validate(proposal);

		// Should not reject for slippage; may accept or defer depending on scoring
		expect(verdict?.kind).not.toBe("reject");
		// (in practice this accepts — sell surplus with zero gas cost)
	});
});

function collateralValidator(
	options: {
		balance?: bigint;
		bufferBalance?: bigint;
		gasPrice?: bigint;
		gasUsed?: bigint;
		siblings?: Awaited<ReturnType<import("../validator.js").FetchInflightData>>["proposals"];
		fetchInflight?: import("../validator.js").FetchInflightData;
	} = {},
) {
	// buyAmount: 0n → order limit is zero, so any positive proposalBuy gives surplus.
	// This prevents the profitability gate from interfering with collateral tests whose
	// purpose is to exercise the exposure math, not scoring.
	setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 0n })));
	// Gas price lives in auction state — patch it if a specific value is needed.
	if (options.gasPrice !== undefined) _patchLocalGasPrice(options.gasPrice);
	const node = fakeNode({
		simulateV1: async () =>
			simulateSuccess(
				990_000n,
				submittedProposal().orderUidHash as Hex,
				options.gasUsed ?? 100_000n,
			),
	});
	const client = {
		...node.client,
		multicall: async ({ contracts }: { contracts: unknown[] }) =>
			contracts.map(() => ({ status: "success", result: options.balance ?? ETHER })),
	} as unknown as PublicClient;
	// Use a very negative minScore to disable the profitability gate for
	// collateral tests — they exercise exposure logic, not scoring.
	return new SimulationValidator(
		client,
		SETTLEMENT,
		ESCROW,
		TRAMPOLINE_FACTORY,
		-(10n ** 30n),
		10_000n,
		ETHER,
		4n,
		ETHER / 100n,
		options.fetchInflight ??
			(async () => ({
				proposals: options.siblings ?? [],
				bufferBalance: options.bufferBalance ?? 0n,
			})),
	);
}

function activeProposal(): Proposal {
	return { ...submittedProposal(), gasUsed: 100_000n };
}

describe("collateral admission", () => {
	it("reserves the absolute cap for a legacy unpriced sibling without rejecting it as unavailable", async () => {
		const validator = collateralValidator({
			siblings: [{ id: 2, gasUsed: null, estimatedGas: null, sellAmountNative: null }],
		});
		expect((await validator.validate(activeProposal()))?.kind).toBe("accept");
	});

	it("accepts when the sibling list is empty and balance covers the single proposal", async () => {
		// With no siblings, the only exposure is the current proposal (400 wei).
		// A balance of exactly 400 wei is sufficient.
		const validator = collateralValidator({
			balance: 400n,
			siblings: [],
		});
		expect((await validator.validate(activeProposal()))?.kind).toBe("accept");
	});

	it("deliberately allows concurrent admissions to share the same collateral snapshot", async () => {
		let readers = 0;
		let release: () => void = () => {};
		const ready = new Promise<void>((resolve) => {
			release = resolve;
		});
		const validator = collateralValidator({
			balance: 500n,
			fetchInflight: async () => {
				readers++;
				if (readers === 2) release();
				await ready;
				return { proposals: [], bufferBalance: 0n };
			},
		});
		const verdicts = await Promise.all([
			validator.validate(activeProposal()),
			validator.validate({ ...activeProposal(), id: 2 }),
		]);
		expect(verdicts.map((v) => v?.kind)).toEqual(["accept", "accept"]);
		// Each proposal reserves 400 wei; their combined 800 wei exceeds 500 wei.
	});
});

describe("buffer debt and collateral", () => {
	it.each([
		{ bufferBalance: -1_000_000n, balance: 399n, kind: "reject" },
		{ bufferBalance: 0n, balance: 400n, kind: "accept" },
		{ bufferBalance: 1n, balance: 400n, kind: "reject" },
	])(
		"checks $balance wei against signed buffer $bufferBalance",
		async ({ bufferBalance, balance, kind }) => {
			expect(
				(await collateralValidator({ bufferBalance, balance }).validate(activeProposal()))?.kind,
			).toBe(kind);
		},
	);
});

describe("post-simulation collateral", () => {
	it("rejects high-gas routes that fit only the old 200k estimate", async () => {
		const verdict = await collateralValidator({
			balance: 300_400n,
			gasPrice: 1n,
			gasUsed: 1_000_000n,
		}).validate(activeProposal());
		expect(verdict).toEqual({ kind: "reject", simulationRan: true, reason: "ExposureCapExceeded" });
	});
	it("defers on a failed collateral snapshot", async () => {
		const verdict = await collateralValidator({
			fetchInflight: async () => {
				throw new Error("DB unavailable");
			},
		}).validate(activeProposal());
		expect(verdict).toBeNull();
	});
});

describe("collateral exposure equality boundary", () => {
	it.each([
		{ balance: 1_030_399n, kind: "reject" },
		{ balance: 1_030_400n, kind: "accept" },
		{ balance: 1_030_401n, kind: "accept" },
	])("admits $balance wei with a 1030400 wei exposure: $kind", async ({ balance, kind }) => {
		expect(
			(
				await collateralValidator({ balance, gasPrice: 1n, gasUsed: 100_000n }).validate({
					...activeProposal(),
					status: "candidate",
				})
			)?.kind,
		).toBe(kind);
	});
});

describe("concurrent simulation metadata reads", () => {
	it("starts authenticator lookup before trampoline resolution completes", async () => {
		let release: (address: string) => void = () => {};
		const trampoline = new Promise<string>((resolve) => {
			release = resolve;
		});
		const node = fakeNode({
			addressOf: () => trampoline,
			authenticator: async () => {
				release(TRAMPOLINE);
				return AUTHENTICATOR;
			},
		});
		// Use buyAmount well below quoteBuyAmount to ensure positive surplus.
		setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 800_000n })));
		const validator = validatorAt(node);
		expect((await validator.validate({ ...activeProposal(), trampoline: null }))?.kind).toBe(
			"accept",
		);
	});
	it("defers when authenticator lookup fails", async () => {
		const node = fakeNode({
			authenticator: async () => {
				throw new Error("RPC unavailable");
			},
		});
		// Use buyAmount well below quoteBuyAmount to ensure positive surplus.
		setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 800_000n })));
		const validator = validatorAt(node);
		expect(await validator.validate(activeProposal())).toBeNull();
	});
});

describe("flash loan proposal simulation", () => {
	function flashloanRecord(): OrderRecord {
		return {
			...sampleRecord(sampleOrder({ buyAmount: 980_000n })),
			flashloanHint: {
				liquidityProvider: "0x1111111111111111111111111111111111111111",
				protocolAdapter: "0x2222222222222222222222222222222222222222",
				receiver: "0x3333333333333333333333333333333333333333",
				token: "0x4444444444444444444444444444444444444444",
				amount: 2n ** 100n,
			},
			preInteractions: [{ target: AUTHENTICATOR, value: 0n, callData: "0x12345678" }],
			postInteractions: [{ target: ESCROW, value: 0n, callData: "0x87654321" }],
		};
	}
	it("simulates the canonical router without optional configuration and accounts for all gas", async () => {
		const record = flashloanRecord();
		setupAuctionState(record);
		const node = fakeNode({
			simulateV1: async () =>
				simulateSuccess(990_000n, submittedProposal().orderUidHash as Hex, 650_000n),
		});
		const verdict = await validatorAt(node).validate(submittedProposal());
		expect(verdict).toMatchObject({
			kind: "accept",
			simulation: { gasUsed: 650_000n, simulationBuyAmount: 990_000n },
		});
		const request = node.simulateCalls[0] as {
			params: [{ blockStateCalls: [{ calls: [{ to: Address; data: Hex }] }] }];
		};
		const call = request.params[0].blockStateCalls[0].calls[0];
		expect(call.to).toBe("0x9da8b48441583a2b93e2ef8213aad0ec0b392c69");
		const outer = decodeFunctionData({ abi: FlashLoanRouterAbi, data: call.data });
		const inner = decodeFunctionData({ abi: GPv2SettlementAbi, data: outer.args[1] });
		expect(outer.args[0][0]).toMatchObject({
			amount: record.flashloanHint?.amount,
			borrower: record.flashloanHint?.protocolAdapter,
		});
		expect(inner.args[3][0]).toEqual(record.preInteractions);
		expect(inner.args[3][2]).toEqual(record.postInteractions);
	});
	it("preserves a custom router, real submitter and hooks through the trace fallback", async () => {
		const record = flashloanRecord();
		setupAuctionState(record);
		const node = fakeNode({
			simulateV1: async () => {
				throw { code: -32601 };
			},
		});
		const customRouter = "0x5555555555555555555555555555555555555555";
		const submitter = "0x6666666666666666666666666666666666666666";
		const validator = validatorAt(node, 0n, 0n, 10_000n, 10n ** 36n, 0n, customRouter, submitter);
		expect(await validator.validate(submittedProposal())).toMatchObject({ kind: "accept" });
		const request = node.simulateCalls[0] as {
			params: [
				{ blockStateCalls: [{ stateOverrides: unknown; calls: [{ to: Address; from: Address }] }] },
			];
		};
		const block = request.params[0].blockStateCalls[0];
		expect(block.calls[0]).toMatchObject({ to: customRouter, from: submitter });
		expect(block.stateOverrides).toBeUndefined();
		const trace = node.traceCalls[0] as {
			params: [
				{ from: Address; to: Address; data: Hex; gas: Hex },
				string,
				{ stateOverrides?: unknown },
			];
		};
		expect(trace.params[0]).toMatchObject({ from: submitter, to: customRouter, gas: "0x30d40" });
		expect(trace.params[2].stateOverrides).toBeUndefined();
		const outer = decodeFunctionData({ abi: FlashLoanRouterAbi, data: trace.params[0].data });
		const inner = decodeFunctionData({ abi: GPv2SettlementAbi, data: outer.args[1] });
		expect(inner.args[3][0]).toEqual(record.preInteractions);
		expect(inner.args[3][2]).toEqual(record.postInteractions);
		expect(node.estimateCalls).toHaveLength(1);
		expect((node.estimateCalls[0] as { params: unknown[] }).params).toHaveLength(2);
	});
	it("rejects an outer loan/repayment failure even when the RPC includes inner Executed logs", async () => {
		setupAuctionState(flashloanRecord());
		const node = fakeNode({
			chainId: 1,
			simulateV1: async () => ({
				...simulateSuccess(990_000n, submittedProposal().orderUidHash as Hex),
				status: "0x0",
				error: { message: "repayment failed", code: -32000, data: "0x" },
			}),
		});
		const verdict = await validatorAt(node).validate(submittedProposal());
		expect(verdict).toMatchObject({
			simulationRan: true,
			kind: "simFailed",
			revertReason: "repayment failed",
			simulationFailureParams: {
				to: "0x9da8b48441583a2b93e2ef8213aad0ec0b392c69",
			},
		});
	});
	it("rejects unsupported Atomic Bundles before simulation", async () => {
		setupAuctionState({ ...sampleRecord(sampleOrder()), hasSettlementWrappers: true });
		const node = fakeNode();
		expect(await validatorAt(node).validate(submittedProposal())).toEqual({
			kind: "reject",
			simulationRan: false,
			reason: "UnsupportedOrder",
		});
		expect(node.counts.simulateV1).toBe(0);
	});
});

// Public order: https://explorer.cow.fi/bnb/orders/0xd584c00c2e60ac2d1fd7b31df0162ab52d38a22f3b332ba2295fef92597e77382394b5662a25b2e83ff39f8e10f9afca000776516af709c0
it("routes the real BNB Aave collateral swap through the router without env configuration", async () => {
	const appData = JSON.parse(bnbCollateralSwap.fullAppData) as { metadata: { flashloan: unknown } };
	// Reconstruct the driver's wire shape from the public order and its appData.
	const auctionOrder = auctionOrderSchema.parse({
		...bnbCollateralSwap,
		fullSellAmount: bnbCollateralSwap.sellAmount,
		fullBuyAmount: bnbCollateralSwap.buyAmount,
		preInteractions: bnbCollateralSwap.interactions.pre,
		postInteractions: bnbCollateralSwap.interactions.post,
		sellTokenSource: "erc20",
		buyTokenDestination: "erc20",
		class: "limit",
		flashloanHint: appData.metadata.flashloan,
	});
	const record = auctionOrderToRecord(auctionOrder);
	const quoteBuyAmount = BigInt(bnbCollateralSwap.buyAmount) + 100_000n;
	const proposal: Proposal = {
		...submittedProposal(),
		orderUid: bnbCollateralSwap.uid as Hex,
		orderUidHash: keccak256(bnbCollateralSwap.uid as Hex),
		sellToken: record.order.sellToken,
		buyToken: record.order.buyToken,
		sellAmount: record.order.sellAmount,
		minBuyAmount: record.order.buyAmount,
		quoteBuyAmount,
		gasLimit: 1_000_000n,
	};
	_setLocalAuctionState({
		auctionId: 1,
		gasPrice: 0n,
		orders: new Map([[proposal.orderUid.toLowerCase(), record]]),
		prices: new Map([
			[proposal.sellToken.toLowerCase(), ETHER],
			[proposal.buyToken.toLowerCase(), ETHER],
		]),
	});
	const node = fakeNode({ chainId: 56, delta: quoteBuyAmount, proposal });
	expect(await validatorAt(node).validate(proposal)).toMatchObject({ kind: "accept" });
	const request = node.simulateCalls[0] as {
		params: [{ blockStateCalls: [{ calls: [{ to: Address; data: Hex }] }] }];
	};
	const call = request.params[0].blockStateCalls[0].calls[0];
	expect(call.to).toBe("0x9da8b48441583a2b93e2ef8213aad0ec0b392c69");
	const outer = decodeFunctionData({ abi: FlashLoanRouterAbi, data: call.data });
	expect(outer.args[0]).toEqual([
		{
			amount: 1554322994666691n,
			borrower: "0xdeCC46a4b09162F5369c5C80383AAa9159bCf192",
			lender: "0x6807dc923806fE8Fd134338EABCA509979a7e0cB",
			token: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
		},
	]);
	const inner = decodeFunctionData({ abi: GPv2SettlementAbi, data: outer.args[1] });
	expect(inner.args[2][0]?.signature.toLowerCase()).toBe(
		`${bnbCollateralSwap.owner}${bnbCollateralSwap.signature.slice(2)}`,
	);
	expect(inner.args[3][0]).toEqual(
		record.preInteractions.map((i) => ({ ...i, target: getAddress(i.target) })),
	);
	expect(inner.args[3][2]).toEqual(
		record.postInteractions.map((i) => ({ ...i, target: getAddress(i.target) })),
	);
});

describe("callTracer simulation fallback", () => {
	function setup() {
		setupAuctionState(
			sampleRecord(sampleOrder({ buyAmount: submittedProposal().quoteBuyAmount - 10_000n })),
		);
	}
	const unavailable = async (): Promise<never> => {
		throw {
			cause: { code: 19, message: "Temporary internal error. Please retry, trace-id: example" },
		};
	};

	it("falls back on dRPC's wrapped internal error and keeps measured output, gas and replay context", async () => {
		setup();
		const delta = submittedProposal().quoteBuyAmount - 1n;
		const node = fakeNode({ chainId: 43114, simulateV1: unavailable, delta });
		const verdict = await validatorAt(node).validate(submittedProposal());
		expect(verdict).toMatchObject({
			kind: "accept",
			simulation: {
				gasUsed: 100_000n,
				estimatedGas: 1_000_000n,
				simulationBuyAmount: delta,
				simulationParams: {
					chainId: 43114,
					blockNumber: "1000",
				},
			},
		});
		const primary = node.simulateCalls[0] as {
			params: [{ blockStateCalls: [{ calls: [unknown]; stateOverrides: unknown }] }, string];
		};
		const transaction = primary.params[0].blockStateCalls[0].calls[0];
		const stateOverrides = primary.params[0].blockStateCalls[0].stateOverrides;
		expect(node.estimateCalls).toEqual([
			{ method: "eth_estimateGas", params: [transaction, "latest", stateOverrides] },
		]);
		expect(node.traceCalls).toEqual([
			{
				method: "debug_traceCall",
				params: [
					{ ...(transaction as object), gas: "0x30d40" },
					"latest",
					{ tracer: "callTracer", tracerConfig: { withLog: true }, timeout: "2s", stateOverrides },
				],
			},
		]);
	});

	it.each([
		new HttpRequestError({ url: "https://rpc.example", status: 503 }),
		{ code: -32601, message: "method not found" },
	])("falls back on supported availability errors: %j", async (error) => {
		setup();
		const node = fakeNode({
			simulateV1: async () => {
				throw error;
			},
		});
		expect(await validatorAt(node).validate(submittedProposal())).toMatchObject({ kind: "accept" });
		expect(node.traceCalls).toHaveLength(1);
	});

	it("does not call tracing or estimation after a successful simulation", async () => {
		setup();
		const node = fakeNode();
		expect(await validatorAt(node).validate(submittedProposal())).toMatchObject({ kind: "accept" });
		expect(node.traceCalls).toEqual([]);
		expect(node.estimateCalls).toEqual([]);
	});

	it("does not fall back after a simulation revert", async () => {
		setup();
		const node = fakeNode({ simulateV1: async () => simulateRevert() });
		expect(await validatorAt(node).validate(submittedProposal())).toMatchObject({
			simulationRan: true,
			kind: "simFailed",
		});
		expect(node.traceCalls).toEqual([]);
		expect(node.estimateCalls).toEqual([]);
	});

	it.each([
		{ code: -32602, message: "invalid params" },
		{ code: 3, message: "execution reverted" },
		{ code: 429, message: "rate limit" },
		{ status: 500, cause: { code: 3, message: "execution reverted" } },
		{ code: 19, message: "unrelated provider error" },
	])("does not hide non-availability errors: %j", async (error) => {
		setup();
		const node = fakeNode({
			simulateV1: async () => {
				throw error;
			},
		});
		expect(await validatorAt(node).validate(submittedProposal())).toBeNull();
		expect(node.traceCalls).toEqual([]);
	});

	it("rejects a reverted outer wrapper even when its child emitted Executed", async () => {
		setup();
		const node = fakeNode({
			simulateV1: unavailable,
			traceCall: async () => ({
				type: "CALL",
				gasUsed: "0x186a0",
				output: "0x",
				error: "execution reverted",
				revertReason: "repayment failed",
				calls: [
					{
						type: "CALL",
						gasUsed: "0x100",
						logs: [buildExecutedLog(TRAMPOLINE, submittedProposal().orderUidHash, 1_000_000n)],
					},
				],
			}),
		});
		expect(await validatorAt(node).validate(submittedProposal())).toMatchObject({
			simulationRan: true,
			kind: "simFailed",
			revertReason: "repayment failed",
		});
	});

	it("ignores Executed logs under reverted ancestors", async () => {
		setup();
		const node = fakeNode({
			simulateV1: unavailable,
			traceCall: async () => ({
				type: "CALL",
				gasUsed: "0x186a0",
				calls: [
					{
						type: "CALL",
						gasUsed: "0x100",
						error: "execution reverted",
						calls: [
							{
								type: "CALL",
								gasUsed: "0x100",
								logs: [buildExecutedLog(TRAMPOLINE, submittedProposal().orderUidHash, 1_000_000n)],
							},
						],
					},
				],
			}),
		});
		expect(await validatorAt(node).validate(submittedProposal())).toMatchObject({
			kind: "reject",
			simulationRan: true,
			reason: "SimulationMissingExecutedEvent",
		});
	});

	it.each([
		null,
		{},
		{ gasUsed: "invalid" },
		{ type: "CALL", gasUsed: "0x0" },
		{ type: "DELEGATECALL", gasUsed: "0x100" },
	])("defers malformed traces: %j", async (trace) => {
		setup();
		const node = fakeNode({ simulateV1: unavailable, traceCall: async () => trace });
		expect(await validatorAt(node).validate(submittedProposal())).toBeNull();
	});

	it("defers when fallback RPC fails", async () => {
		setup();
		const node = fakeNode({
			simulateV1: unavailable,
			traceCall: async () => {
				throw new Error("trace unavailable");
			},
		});
		expect(await validatorAt(node).validate(submittedProposal())).toBeNull();
	});

	it.each(["0x0", "not-hex", null])("defers invalid gas estimates: %j", async (gas) => {
		setup();
		const node = fakeNode({ simulateV1: unavailable, estimateGas: async () => gas });
		expect(await validatorAt(node).validate(submittedProposal())).toBeNull();
		expect(node.traceCalls).toEqual([]);
	});

	it("defers gas estimation transport errors without tracing", async () => {
		setup();
		const node = fakeNode({
			simulateV1: unavailable,
			estimateGas: async () => {
				throw new Error("estimate unavailable");
			},
		});
		expect(await validatorAt(node).validate(submittedProposal())).toBeNull();
		expect(node.traceCalls).toEqual([]);
	});

	it("applies profitability to the observed trace delta rather than the quote", async () => {
		setup();
		const node = fakeNode({
			simulateV1: unavailable,
			delta: submittedProposal().quoteBuyAmount - 10_000n,
		});
		expect(await validatorAt(node).validate(submittedProposal())).toEqual({
			kind: "reject",
			simulationRan: true,
			reason: "Unprofitable",
		});
	});

	it("keeps an execution revert from gas estimation as a simulation failure", async () => {
		setup();
		const node = fakeNode({
			simulateV1: unavailable,
			estimateGas: async () => {
				throw {
					cause: {
						code: 3,
						data: `0x08c379a0${encodeAbiParameters([{ type: "string" }], ["GPv2: order filled"]).slice(2)}`,
					},
				};
			},
		});
		expect(await validatorAt(node).validate(submittedProposal())).toMatchObject({
			simulationRan: true,
			kind: "simFailed",
			revertReason: "GPv2: order filled",
		});
		expect(node.traceCalls).toEqual([]);
	});
});

describe("Trampoline deployment finality", () => {
	it.each([undefined, "0x"] as const)(
		"does not simulate or accept an unfinalized deployment (%s)",
		async (code) => {
			setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 980_000n })));
			const node = fakeNode({ finalizedCode: async () => code });
			expect(await validatorAt(node).validate(activeProposal())).toEqual({
				kind: "reject",
				simulationRan: false,
				reason: "TrampolineNotFinalized",
			});
			expect(node.codeCalls).toEqual([{ address: TRAMPOLINE, blockTag: "finalized" }]);
			expect(node.counts.simulateV1).toBe(0);
		},
	);

	it("rechecks absent code and accepts once the deployment finalizes", async () => {
		setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 980_000n })));
		let code: Hex | undefined;
		const node = fakeNode({ finalizedCode: async () => code });
		const validator = validatorAt(node);
		expect(await validator.validate(activeProposal())).toEqual({
			kind: "reject",
			simulationRan: false,
			reason: "TrampolineNotFinalized",
		});
		code = "0x6000";
		expect((await validator.validate(activeProposal()))?.kind).toBe("accept");
		expect((await validator.validate(activeProposal()))?.kind).toBe("accept");
		// Only finalized existence is cached; a missing deployment must be retried.
		expect(node.codeCalls).toHaveLength(2);
		expect(node.counts.addressOf).toBe(2);
		expect(node.counts.simulateV1).toBe(2);
	});

	it("does not fall back to latest when the finality read fails", async () => {
		setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 980_000n })));
		const node = fakeNode({
			finalizedCode: async () => {
				throw new Error("unsupported block tag");
			},
		});
		const validator = validatorAt(node);
		expect(await validator.validate(activeProposal())).toBeNull();
		expect(await validator.validate(activeProposal())).toBeNull();
		expect(node.codeCalls.map((call) => call.blockTag)).toEqual(["finalized", "finalized"]);
		expect(node.counts.simulateV1).toBe(0);
	});

	it("checks finalized code for a newly resolved Trampoline address", async () => {
		setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 980_000n })));
		const node = fakeNode({ finalizedCode: async () => undefined });
		expect(await validatorAt(node).validate({ ...activeProposal(), trampoline: null })).toEqual({
			kind: "reject",
			simulationRan: false,
			reason: "TrampolineNotFinalized",
		});
		expect(node.counts.addressOf).toBe(1);
		expect(node.codeCalls).toEqual([{ address: TRAMPOLINE, blockTag: "finalized" }]);
	});
});

describe("SimulationValidator same-asset orders", () => {
	it.each([OrderKind.SELL, OrderKind.BUY])(
		"rejects %s orders before price checks and simulation",
		async (kind) => {
			const proposal = submittedProposal();
			const buyToken = proposal.sellToken.toLowerCase() as Address;
			const record = sampleRecord(sampleOrder({ sellToken: proposal.sellToken, buyToken, kind }));
			setupAuctionState(record, new Map());
			const node = fakeNode();
			expect(await validatorAt(node).validate({ ...proposal, buyToken })).toEqual({
				kind: "reject",
				simulationRan: false,
				reason: "NoSameAssetOrders",
			});
			expect(node.counts).toEqual({ addressOf: 0, simulateV1: 0 });
			expect(node.traceCalls).toEqual([]);
			expect(node.estimateCalls).toEqual([]);
		},
	);
});

it.each([false, true])(
	"rejects native/wrapped-native before simulation (reverse=%s)",
	async (reverse) => {
		const weth = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
		const sellToken = reverse ? (BUY_ETH_ADDRESS as Address) : weth;
		const buyToken = reverse ? weth : (BUY_ETH_ADDRESS as Address);
		const proposal = { ...submittedProposal(), sellToken, buyToken };
		setupAuctionState(sampleRecord(sampleOrder({ sellToken, buyToken })), new Map());
		const node = fakeNode({ chainId: 1 });
		expect(await validatorAt(node).validate(proposal)).toEqual({
			kind: "reject",
			simulationRan: false,
			reason: "NoSameAssetOrders",
		});
		expect(node.counts).toEqual({ addressOf: 0, simulateV1: 0 });
		expect(node.traceCalls).toEqual([]);
		expect(node.estimateCalls).toEqual([]);
	},
);

describe("signed allowance simulation gas", () => {
	it.each([200_000n, 80_000n])(
		"preserves raw %s gas while pricing the signed budget",
		async (rawGas) => {
			const proposal = submittedProposal();
			setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 0n })));
			const node = fakeNode({
				simulateV1: async () => simulateSuccess(990_000n, proposal.orderUidHash, rawGas),
			});
			expect(await validatorAt(node).validate(proposal)).toMatchObject({
				kind: "accept",
				simulation: { gasUsed: rawGas, estimatedGas: rawGas + 900_000n },
			});
		},
	);
	it.each([
		"duplicate",
		"uid",
		"floor",
		"ceiling",
		"zero",
		"over-budget",
		"missing",
		"emitter",
		"malformed",
	])("rejects an untrustworthy execution measurement: %s", async (kind) => {
		const proposal = submittedProposal();
		setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 0n })));
		const altered = {
			...proposal,
			minBuyAmount: kind === "floor" ? 1n : proposal.minBuyAmount,
			quoteBuyAmount: kind === "ceiling" ? 1n : proposal.quoteBuyAmount,
		};
		const log = buildExecutedLog(
			TRAMPOLINE,
			kind === "uid" ? `0x${"11".repeat(32)}` : proposal.orderUidHash,
			990_000n,
			altered,
			kind === "zero" ? 0n : kind === "over-budget" ? 1_000_001n : 100_000n,
		);
		if (kind === "emitter") log.address = SETTLEMENT;
		if (kind === "malformed") log.data = "0x";
		const node = fakeNode({
			simulateV1: async () => ({
				...simulateSuccess(990_000n, proposal.orderUidHash),
				logs: kind === "missing" ? [] : kind === "duplicate" ? [log, log] : [log],
			}),
		});
		expect(await validatorAt(node).validate(proposal)).toMatchObject({
			kind: "reject",
			reason: "SimulationMissingExecutedEvent",
		});
	});
	it("reserves a submitted sibling's estimated gas instead of its raw simulation", async () => {
		const validator = collateralValidator({
			balance: 1_200_000n,
			gasPrice: 1n,
			siblings: [
				{ id: 2, gasUsed: 100_000n, estimatedGas: 1_000_000n, sellAmountNative: 1_000_000n },
			],
		});
		expect(await validator.validate(activeProposal())).toMatchObject({
			kind: "reject",
			reason: "ExposureCapExceeded",
		});
	});
});

it("rejects profitability based on the signed allowance rather than the cheap simulation", async () => {
	setupAuctionState(sampleRecord(sampleOrder({ buyAmount: 0n })));
	_patchLocalGasPrice(1n);
	const node = fakeNode();
	expect(await validatorAt(node, 1n).validate(submittedProposal())).toMatchObject({
		kind: "reject",
		reason: "Unprofitable",
	});
});
