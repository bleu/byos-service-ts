import { BUY_ETH_ADDRESS } from "@byos/common";
import { Hono } from "hono";
import type { Address, Hex, PublicClient } from "viem";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestContext } from "../../../../test/setup.js";
import { createDb } from "../../../db/index.js";
import { nativeBuyAuctionOrder } from "../../blockchain/__tests__/fixtures/native-buy-order.js";
import { EscrowValidator } from "../../blockchain/escrow.js";
import { type Candidate, CandidateStore } from "../../candidate-store.js";
import * as store from "../../storage.js";
import { createSolveRoute } from "../solve.js";

let ctx: TestContext;

beforeAll(async () => {
	ctx = await createTestDb();
});

afterAll(async () => {
	await ctx.cleanup();
});

const SELL_TOKEN = "0xb1f1ee126e9c96231cc3d3fad7c08b4cf873b1f1";
const BUY_TOKEN = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TRAMPOLINE = "0x4444444444444444444444444444444444441234" as Address;
const ORDER_UID = `0x${"ab".repeat(56)}`;
const AUCTION_ID = 1;

let idCounter = 1;
let nonceCounter = 0n;

function sampleCandidate(overrides?: Partial<Candidate>): Candidate {
	return {
		id: idCounter++,
		subSolver: "0xe05fcc23807536bee418f142d19fa0d21bb0cff7" as Address,
		orderUid: ORDER_UID,
		orderUidHash: `0x${"cc".repeat(32)}` as Hex,
		sellAmount: 1_000_000n,
		minBuyAmount: 1_000_000n,
		quoteBuyAmount: 1_000_000n,
		gasLimit: 1_000_000n,
		sellToken: SELL_TOKEN as Address,
		buyToken: BUY_TOKEN as Address,
		interactions: [],
		interactionsHash: `0x${"dd".repeat(32)}` as Hex,
		validUntil: BigInt(Math.floor(Date.now() / 1000) + 3600),
		nonce: nonceCounter++,
		signature: `0x${"ee".repeat(65)}` as Hex,
		auctionId: AUCTION_ID,
		gasUsed: 100_000n,
		estimatedGas: 100_000n,
		trampoline: TRAMPOLINE,
		simulationBuyAmount: null,
		sellTokenRefPrice: "1000000000000000000",
		createdAt: new Date(),
		...overrides,
	};
}

function buildAuction(orderUid = ORDER_UID) {
	return {
		id: String(AUCTION_ID),
		effectiveGasPrice: "0",
		deadline: new Date().toISOString(),
		surplusCapturingJitOrderOwners: [],
		orders: [
			{
				uid: orderUid,
				sellToken: SELL_TOKEN,
				buyToken: BUY_TOKEN,
				sellAmount: "1000000",
				fullSellAmount: "1000000",
				buyAmount: "700000", // order limit < quoteBuyAmount (1_000_000) → positive surplus
				fullBuyAmount: "700000",
				validTo: Math.floor(Date.now() / 1000) + 3600,
				kind: "sell",
				owner: "0x0000000000000000000000000000000000000001",
				partiallyFillable: false,
				preInteractions: [],
				postInteractions: [],
				sellTokenSource: "erc20",
				buyTokenDestination: "erc20",
				class: "market",
				appData: `0x${"00".repeat(32)}`,
				signingScheme: "eip712",
				signature: `0x${"ab".repeat(65)}`,
			},
		],
		tokens: {
			[SELL_TOKEN]: { referencePrice: String(10n ** 18n), availableBalance: "0", trusted: true },
			[BUY_TOKEN]: { referencePrice: String(10n ** 18n), availableBalance: "0", trusted: true },
		},
	};
}

function createSolveApp(
	candidateStore: CandidateStore,
	cachedBalance: (address: Address) => bigint | null = () => 10n ** 30n,
) {
	return new Hono().route(
		"/",
		createSolveRoute({
			chainId: 1,
			db: ctx.db,
			candidateStore,
			validator: {
				validate: async () => null,
				cachedBalance,
			},
			onAuditEvent: () => {},
		}),
	);
}

async function postSolve(app: Hono, body: unknown) {
	const res = await app.request("/solve", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return res.json() as Promise<{
		solutions: Array<{
			id: number;
			prices: Record<string, string>;
			interactions: Array<{ target: string; callData: string }>;
		}>;
	}>;
}

describe("/solve clearing price uses effectiveBuyAmount", () => {
	it("leaves native-buy unwrapping to the driver and returns wrapped-token prices", async () => {
		const sellToken = nativeBuyAuctionOrder.sellToken.toLowerCase() as Address;
		const buyToken = nativeBuyAuctionOrder.buyToken.toLowerCase() as Address;
		const candidateStore = new CandidateStore();
		candidateStore.add(
			sampleCandidate({
				orderUid: nativeBuyAuctionOrder.uid,
				sellToken,
				buyToken,
				sellAmount: BigInt(nativeBuyAuctionOrder.fullSellAmount),
				minBuyAmount: 2_000_000_000_000_000n,
				quoteBuyAmount: 2_000_000_000_000_000n,
				gasLimit: 1_000_000n,
			}),
		);
		const json = await postSolve(createSolveApp(candidateStore), {
			...buildAuction(),
			orders: [{ ...nativeBuyAuctionOrder, sellToken, buyToken }],
			tokens: {
				[sellToken]: { referencePrice: String(10n ** 18n), availableBalance: "0", trusted: true },
				[buyToken]: { referencePrice: String(10n ** 18n), availableBalance: "0", trusted: true },
			},
		});
		expect(json.solutions).toHaveLength(1);
		const solution = json.solutions[0]!;
		expect(solution.prices[buyToken]).toBe(nativeBuyAuctionOrder.fullSellAmount);
		// Only funding and trampoline execution: no solver-supplied unwrap.
		expect(solution.interactions).toHaveLength(2);
		expect(solution.interactions.map((i) => i.target.toLowerCase())).toEqual([
			sellToken,
			TRAMPOLINE.toLowerCase(),
		]);
	});

	it("uses simulationBuyAmount as clearing price when it is lower than quoteBuyAmount", async () => {
		const quoteBuyAmount = 1_000_000n;
		const simulationBuyAmount = 800_000n; // route delivered less than quoted

		const candidateStore = new CandidateStore();
		const candidate = sampleCandidate({ quoteBuyAmount, simulationBuyAmount });
		candidateStore.add(candidate);

		const json = await postSolve(createSolveApp(candidateStore), buildAuction());

		expect(json.solutions).toHaveLength(1);
		expect((await store.get(ctx.db, candidate.id))?.settlementPenaltyCap).toBe(400n);
		const prices = json.solutions[0]!.prices;
		// Clearing price for sellToken must use simulationBuyAmount (800_000),
		// not quoteBuyAmount (1_000_000).
		expect(prices[SELL_TOKEN]).toBe("800000");
		expect(prices[SELL_TOKEN]).not.toBe("1000000");
	});

	it("uses quoteBuyAmount as clearing price when simulationBuyAmount is higher", async () => {
		const quoteBuyAmount = 1_000_000n;
		const simulationBuyAmount = 1_050_000n; // route over-delivered — quote is still the commitment

		const candidateStore = new CandidateStore();
		const candidate = sampleCandidate({
			quoteBuyAmount,
			gasLimit: 1_000_000n,
			simulationBuyAmount,
			orderUid: `0x${"cd".repeat(56)}`,
		});
		candidateStore.add(candidate);

		const json = await postSolve(
			createSolveApp(candidateStore),
			buildAuction(`0x${"cd".repeat(56)}`),
		);

		expect(json.solutions).toHaveLength(1);
		const prices = json.solutions[0]!.prices;
		// Over-delivery: effectiveBuyAmount falls back to quoteBuyAmount
		expect(prices[SELL_TOKEN]).toBe("1000000");
	});

	it("uses quoteBuyAmount as clearing price when simulationBuyAmount is null", async () => {
		const quoteBuyAmount = 1_000_000n;
		const orderUid = `0x${"ef".repeat(56)}`;

		const candidateStore = new CandidateStore();
		const candidate = sampleCandidate({
			quoteBuyAmount,
			gasLimit: 1_000_000n,
			simulationBuyAmount: null,
			orderUid,
		});
		candidateStore.add(candidate);

		const json = await postSolve(createSolveApp(candidateStore), buildAuction(orderUid));

		expect(json.solutions).toHaveLength(1);
		const prices = json.solutions[0]!.prices;
		// effectiveBuyAmount falls back to quoteBuyAmount when simulationBuyAmount is null
		expect(prices[SELL_TOKEN]).toBe("1000000");
	});
});

describe("/solve same-asset order policy", () => {
	it.each(["sell", "buy"])("skips cached candidates for same-asset %s orders", async (kind) => {
		const candidateStore = new CandidateStore();
		candidateStore.add(sampleCandidate({ buyToken: SELL_TOKEN as Address }));
		const auction = buildAuction();
		Object.assign(auction.orders[0]!, {
			buyToken: SELL_TOKEN.toUpperCase().replace("0X", "0x"),
			kind,
		});
		const json = await postSolve(createSolveApp(candidateStore), auction);
		expect(json.solutions).toEqual([]);
	});
});

it.each([false, true])(
	"skips cached native/wrapped-native candidates (reverse=%s)",
	async (reverse) => {
		const weth = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
		const sellToken = reverse ? BUY_ETH_ADDRESS : weth;
		const buyToken = reverse ? weth : BUY_ETH_ADDRESS;
		const candidateStore = new CandidateStore();
		candidateStore.add(
			sampleCandidate({ sellToken: sellToken as Address, buyToken: buyToken as Address }),
		);
		const auction = buildAuction();
		Object.assign(auction.orders[0]!, { sellToken, buyToken });
		const json = await postSolve(createSolveApp(candidateStore), auction);
		expect(json.solutions).toEqual([]);
	},
);

it("does not select a loose candidate retained from before v1 cutover", async () => {
	const candidate = sampleCandidate({ minBuyAmount: 900_000n });
	const candidateStore = new CandidateStore();
	await candidateStore.add(candidate);
	const json = await postSolve(createSolveApp(candidateStore), buildAuction(candidate.orderUid));
	expect(json.solutions).toHaveLength(0);
});

it("filters cached bids after another replica records a collection and accepts a fresh bid", async () => {
	const subSolver: Address = "0x1000000000000000000000000000000000000042";
	const orderUid = `0x${"42".repeat(56)}`;
	const before = sampleCandidate({ subSolver, orderUid, createdAt: new Date(0) });
	const candidates = new CandidateStore();
	candidates.add(before);
	const app = createSolveApp(candidates);
	expect((await postSolve(app, buildAuction(orderUid))).solutions).toHaveLength(1);

	let balance = 20n;
	const multicall = vi.fn(async () => [{ status: "success", result: balance }]);
	const validator = new EscrowValidator(
		{ multicall } as unknown as PublicClient,
		TRAMPOLINE,
		1n,
		undefined,
		(address) => store.collateralEpoch(ctx.db, address),
	);
	expect(await validator.getBalance(subSolver)).toBe(20n);
	expect(await validator.getBalance(subSolver)).toBe(20n);
	expect(multicall).toHaveBeenCalledTimes(1);

	const { db: writer, client } = createDb(ctx.url);
	try {
		const operation = await store.createDebitOperation(writer, {
			sourceKind: "revert",
			sourceId: "collection-invalidation",
			subSolver,
			amount: 10n,
			reason: `0x${"42".repeat(32)}`,
		});
		await store.claimDebitOperation(writer, operation.id, "collector", 60);
		expect(
			await store.recordDebitCollection(writer, operation.id, "collector", {
				collectedAmount: 10n,
				shortfall: 0n,
			}),
		).toBe(true);
		balance = 10n;
		expect(await validator.getBalance(subSolver)).toBe(10n);
		expect(multicall).toHaveBeenCalledTimes(2);
		expect((await postSolve(app, buildAuction(orderUid))).solutions).toHaveLength(0);

		const after = sampleCandidate({ subSolver, orderUid });
		candidates.add(after);
		expect((await postSolve(app, buildAuction(orderUid))).solutions).toHaveLength(1);
	} finally {
		await client.end();
	}
});

describe("/solve cumulative collateral", () => {
	const floor = 10n ** 16n;
	const sellPrice = 10n ** 34n;
	const orderUids = [`0x${"91".repeat(56)}`, `0x${"92".repeat(56)}`];

	function auctionFor(...uids: string[]) {
		const auction = buildAuction();
		auction.orders = uids.map((uid) => ({ ...auction.orders[0]!, uid }));
		auction.tokens[SELL_TOKEN].referencePrice = sellPrice.toString();
		return auction;
	}

	it("uses the next ranked route when the first submitted bid exhausts the sub-solver's collateral", async () => {
		const candidates = new CandidateStore();
		const subSolver = "0x0000000000000000000000000000000000000091" as Address;
		const alternate = "0x0000000000000000000000000000000000000092" as Address;
		const first = sampleCandidate({ orderUid: orderUids[0], subSolver });
		const second = sampleCandidate({ orderUid: orderUids[1], subSolver });
		const fallback = sampleCandidate({
			orderUid: orderUids[1],
			subSolver: alternate,
			minBuyAmount: 900_000n,
			quoteBuyAmount: 900_000n,
		});
		for (const candidate of [first, second, fallback]) candidates.add(candidate);
		const result = await postSolve(
			createSolveApp(candidates, () => floor + 130_000n),
			{
				...auctionFor(...orderUids),
				effectiveGasPrice: "1",
			},
		);
		expect(result.solutions.map((solution) => solution.id)).toEqual([first.id, fallback.id]);
		expect(await store.getIncludingLog(ctx.db, second.id)).toMatchObject({ status: "rejected" });
	});

	it("commits every order's bid within the sub-solver's collateral in one /solve", async () => {
		const uids = ["a1", "a2", "a3", "a4", "a5"].map((byte) => `0x${byte.repeat(56)}`);
		const subSolver = "0x0000000000000000000000000000000000000096" as Address;
		const alternate = "0x0000000000000000000000000000000000000097" as Address;
		const candidates = new CandidateStore();
		const best = uids.map((orderUid) => sampleCandidate({ orderUid, subSolver }));
		const fallbacks = uids.map((orderUid) =>
			sampleCandidate({
				orderUid,
				subSolver: alternate,
				minBuyAmount: 900_000n,
				quoteBuyAmount: 900_000n,
			}),
		);
		for (const candidate of [...best, ...fallbacks]) candidates.add(candidate);
		// Each bid reserves floor + 130k gas at a gas price of 1: room for three.
		const result = await postSolve(
			createSolveApp(candidates, (address) =>
				address.toLowerCase() === subSolver ? 3n * (floor + 130_000n) : 10n ** 30n,
			),
			{ ...auctionFor(...uids), effectiveGasPrice: "1" },
		);
		expect(result.solutions.map((solution) => solution.id)).toEqual([
			best[0]?.id,
			best[1]?.id,
			best[2]?.id,
			fallbacks[3]?.id,
			fallbacks[4]?.id,
		]);
		expect((await store.fetchInflightDataBySubSolver(ctx.db, subSolver)).proposals).toHaveLength(3);
		expect(await store.getIncludingLog(ctx.db, best[3]?.id ?? 0)).toMatchObject({
			status: "rejected",
			rejectionReason: "SubsolverOutbid",
		});
	});

	it("admits only one bid across concurrent /solve requests", async () => {
		const subSolver = "0x0000000000000000000000000000000000000093" as Address;
		const results = await Promise.all(
			orderUids.map(async (orderUid) => {
				const candidates = new CandidateStore();
				candidates.add(sampleCandidate({ orderUid, subSolver }));
				return postSolve(
					createSolveApp(candidates, () => floor),
					auctionFor(orderUid),
				);
			}),
		);
		expect(results.flatMap((result) => result.solutions)).toHaveLength(1);
		expect((await store.fetchInflightDataBySubSolver(ctx.db, subSolver)).proposals).toHaveLength(1);
	});

	it("skips on an insert failure and releases the lock for the next order", async () => {
		const subSolver = "0x0000000000000000000000000000000000000094" as Address;
		const first = sampleCandidate({ orderUid: orderUids[0], subSolver });
		const next = sampleCandidate({ orderUid: orderUids[1], subSolver });
		await store.insertAsSubmitted(ctx.db, { ...first, subSolver: next.trampoline }, "0", {
			sellTokenRefPrice: "0",
			surplusTokenRefPrice: "0",
			auctionGasPrice: "0",
			clearingPrices: {},
		});
		const candidates = new CandidateStore();
		candidates.add(first);
		candidates.add(next);
		const result = await postSolve(
			createSolveApp(candidates, () => floor),
			auctionFor(...orderUids),
		);
		expect(result.solutions.map((solution) => solution.id)).toEqual([next.id]);
	});

	it("keeps exposure reserved between a revert and creation of its penalty operation", async () => {
		const subSolver = "0x0000000000000000000000000000000000000095" as Address;
		const first = sampleCandidate({ orderUid: orderUids[0], subSolver });
		const candidates = new CandidateStore();
		const app = createSolveApp(candidates, () => floor);
		candidates.add(first);
		expect((await postSolve(app, auctionFor(first.orderUid))).solutions).toHaveLength(1);
		const submitted = await store.getIncludingLog(ctx.db, first.id);
		if (!submitted) throw new Error("expected submitted proposal");
		await store.applySettlementOutcome(ctx.db, submitted, {
			kind: "reverted",
			txHash: `0x${"95".repeat(32)}`,
		});
		const next = sampleCandidate({ orderUid: orderUids[1], subSolver });
		candidates.add(next);
		expect((await postSolve(app, auctionFor(next.orderUid))).solutions).toEqual([]);
	});

	it("skips a real bid when a cached balance is unavailable", async () => {
		const candidate = sampleCandidate({ orderUid: orderUids[0] });
		const candidates = new CandidateStore();
		candidates.add(candidate);
		expect(
			(
				await postSolve(
					createSolveApp(candidates, () => null),
					auctionFor(candidate.orderUid),
				)
			).solutions,
		).toEqual([]);
	});
});
