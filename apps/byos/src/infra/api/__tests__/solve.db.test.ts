import { BUY_ETH_ADDRESS } from "@byos/common";
import { Hono } from "hono";
import type { Address, Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestContext } from "../../../../test/setup.js";
import type { TokenAllowlist } from "../../../domain/token-allowlist.js";
import { nativeBuyAuctionOrder } from "../../blockchain/__tests__/fixtures/native-buy-order.js";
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
		minBuyAmount: 950_000n,
		quoteBuyAmount: 1_000_000n,
		sellToken: SELL_TOKEN as Address,
		buyToken: BUY_TOKEN as Address,
		interactions: [],
		interactionsHash: `0x${"dd".repeat(32)}` as Hex,
		validUntil: BigInt(Math.floor(Date.now() / 1000) + 3600),
		nonce: nonceCounter++,
		signature: `0x${"ee".repeat(65)}` as Hex,
		auctionId: AUCTION_ID,
		gasUsed: 100_000n,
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

function createSolveApp(candidateStore: CandidateStore, tokenAllowlist?: TokenAllowlist) {
	return new Hono().route(
		"/",
		createSolveRoute({
			chainId: 1,
			db: ctx.db,
			candidateStore,
			tokenAllowlist,
			validator: {
				validate: async () => null,
				beginAuction: () => {},
				prefetchBalances: async () => {},
			} as any,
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

it("excludes a cached candidate removed from the allowlist before selection", async () => {
	const allowed = new Set([SELL_TOKEN.toLowerCase(), BUY_TOKEN.toLowerCase()]);
	const tokenAllowlist = { allows: (address: string) => allowed.has(address.toLowerCase()) };
	const candidates = new CandidateStore();
	const candidate = sampleCandidate({ orderUid: `0x${"ef".repeat(56)}` });
	candidates.add(candidate);
	const app = createSolveApp(candidates, tokenAllowlist);
	allowed.delete(BUY_TOKEN.toLowerCase());
	const result = await postSolve(app, buildAuction(candidate.orderUid));
	expect(result.solutions).toEqual([]);
	expect(await store.get(ctx.db, candidate.id)).toBeNull();
	expect(await store.getIncludingLog(ctx.db, candidate.id)).toMatchObject({
		status: "rejected",
		rejectionReason: "TokenNotAllowed",
	});
	expect(candidates.getAll()).toHaveLength(0);
});
