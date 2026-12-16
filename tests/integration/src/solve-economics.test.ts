// Ported from the Rust /solve tests (byos infra/api/mod.rs). Rust gives each
// test a fresh database; this suite shares one, so every test owns a distinct
// order UID and, where it matters, a distinct auction id.
import type { Auction, SolveResponse } from "@byos/byos/src/infra/api/types.js";
import { _setLocalAuctionState } from "@byos/byos/src/infra/auction-state.js";
import { SimulationValidator } from "@byos/byos/src/infra/blockchain/validator.js";
import type { PenaltyWorkerConfig } from "@byos/byos/src/infra/jobs/penalty.js";
import { runRevertDebits } from "@byos/byos/src/infra/jobs/penalty.js";
import { pendingPenaltyBalance } from "@byos/byos/src/infra/penalty-ledger.js";
import * as store from "@byos/byos/src/infra/storage.js";
import {
	encodeTrampolineInteractions,
	OrderKind,
	OrderStatus,
	SigningScheme,
	TrampolineAbi,
} from "@byos/common";
import type { Address, Hex, PublicClient } from "viem";
import { encodeAbiParameters, encodeEventTopics, keccak256 } from "viem";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createTestApp,
	OTHER_SIGNER_ACCOUNT,
	SIGNER_ACCOUNT,
	seedCandidate,
	seedProposal,
	signAndSubmitProposal,
	type TestApp,
} from "./helpers.js";

let app: TestApp;

beforeAll(async () => {
	app = await createTestApp();
});

afterAll(async () => {
	await app.ctx.cleanup();
});

const SELL_TOKEN = `0x${"11".repeat(20)}` as Address;
const BUY_TOKEN = `0x${"22".repeat(20)}` as Address;
const TRAMPOLINE = `0x${"55".repeat(20)}` as Address;

const uid = (byte: string) => `0x${byte.repeat(56)}`;

/** Rust's auction_json: one order on the parity-priced token pair. */
function auctionJson(
	orderUid: string,
	kind: "sell" | "buy",
	sellAmount: string,
	buyAmount: string,
	gasPrice: string,
): Auction {
	return {
		id: "1",
		tokens: {
			[SELL_TOKEN]: {
				referencePrice: "1000000000000000000",
				availableBalance: "0",
				trusted: false,
			},
			[BUY_TOKEN]: {
				referencePrice: "1000000000000000000",
				availableBalance: "0",
				trusted: false,
			},
		},
		orders: [
			{
				uid: orderUid,
				sellToken: SELL_TOKEN,
				buyToken: BUY_TOKEN,
				sellAmount,
				fullSellAmount: sellAmount,
				buyAmount,
				fullBuyAmount: buyAmount,
				validTo: 4294967295,
				kind,
				owner: "0x0000000000000000000000000000000000000000",
				partiallyFillable: false,
				preInteractions: [],
				postInteractions: [],
				sellTokenSource: "erc20",
				buyTokenDestination: "erc20",
				class: "limit",
				appData: `0x${"00".repeat(32)}`,
				signingScheme: "eip712",
				signature: "0x",
			},
		],
		effectiveGasPrice: gasPrice,
		deadline: new Date().toISOString(),
	};
}

async function postSolve(auction: Auction): Promise<SolveResponse> {
	const resp = await app.internalApp.request("/solve", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(auction),
	});
	expect(resp.status).toBe(200);
	return resp.json();
}

/** Rust's insert_active_proposal(_with_gas). */
async function seedActive(
	orderUid: string,
	sellAmount: bigint,
	minBuyAmount: bigint,
	gasUsed = 200_000n,
	auctionId = 1,
): Promise<number> {
	return seedCandidate(app, {
		orderUid,
		sellAmount,
		minBuyAmount,
		quoteBuyAmount: minBuyAmount,
		gasLimit: 1_000_000n,
		gasUsed,
		trampoline: "0x0000000000000000000000000000000000000000" as Address,
		auctionId,
	});
}

/** Both tokens priced at parity and 1 wei per gas, so the cut in sell-token
 * atoms is just the effective gas: 200_000 simulated plus the buffer. */
const CUT_AT_PARITY = 230_000n;

describe("/solve economics", () => {
	it("sell order prices are cross-multiplied", async () => {
		const u = uid("e1");
		await seedActive(u, 1_000n, 950n);

		const { solutions } = await postSolve(auctionJson(u, "sell", "1000", "900", "0"));
		expect(solutions).toHaveLength(1);
		// sell_token price = proposal.buy_amount, buy_token price = proposal.sell_amount
		expect(solutions[0]?.prices[SELL_TOKEN]).toBe("950");
		expect(solutions[0]?.prices[BUY_TOKEN]).toBe("1000");
	});

	it("sell order executed amount is sell", async () => {
		const u = uid("e2");
		await seedActive(u, 1_000n, 950n);

		const { solutions } = await postSolve(auctionJson(u, "sell", "1000", "900", "0"));
		expect(solutions[0]?.trades[0]?.executedAmount).toBe("1000");
	});

	it("buy order executed amount is buy", async () => {
		const u = uid("e3");
		await seedActive(u, 950n, 900n);

		const { solutions } = await postSolve(auctionJson(u, "buy", "1000", "900", "0"));
		expect(solutions[0]?.trades[0]?.executedAmount).toBe("900");
	});

	// The driver checks executed + fee == order.sellAmount on a sell order,
	// and rejects a solution that declares no fee at all.
	it("declares the gas cut on a sell order", async () => {
		const u = uid("e4");
		await seedActive(u, 1_000_000_000n, 1_000_000_000n);

		const { solutions } = await postSolve(auctionJson(u, "sell", "1000000000", "900000000", "1"));
		const trade = solutions[0]?.trades[0];
		expect(trade?.fee).toBe(CUT_AT_PARITY.toString());
		expect(trade?.executedAmount).toBe((1_000_000_000n - CUT_AT_PARITY).toString());
		expect(BigInt(trade?.executedAmount ?? "0") + BigInt(trade?.fee ?? "0")).toBe(1_000_000_000n);
	});

	// A buy order's cut rides alongside an unchanged execution.
	it("declares the gas cut on a buy order", async () => {
		const u = uid("e5");
		await seedActive(u, 950_000_000n, 900_000_000n);

		const { solutions } = await postSolve(auctionJson(u, "buy", "1000000000", "900000000", "1"));
		const trade = solutions[0]?.trades[0];
		expect(trade?.executedAmount).toBe("900000000");
		expect(trade?.fee).toBe(CUT_AT_PARITY.toString());
	});

	// If the cut ever moved the price vector, encode_settle would stop
	// producing the transaction ADR-0012 simulated.
	it("clearing prices are unchanged by the cut", async () => {
		const u = uid("e6");
		await seedActive(u, 1_000_000_000n, 1_000_000_000n);

		const { solutions } = await postSolve(auctionJson(u, "sell", "1000000000", "900000000", "1"));
		expect(solutions[0]?.prices[SELL_TOKEN]).toBe("1000000000");
		expect(solutions[0]?.prices[BUY_TOKEN]).toBe("1000000000");
	});

	// The score alone will not catch a breach: at parity it sees 300_000 wei
	// of surplus against a 230_000 wei gas bill and says yes, while the cut
	// costs the user 460_000 buy-token atoms and breaks their limit.
	it("skips a proposal whose cut breaches the signed limit", async () => {
		const u = uid("e7");
		await seedActive(u, 1_000_000_000n, 2_000_000_000n);

		const thin = await postSolve(auctionJson(u, "sell", "1000000000", "1999700000", "1"));
		expect(
			thin.solutions,
			"a cut that breaches the signed buy amount must not be bid",
		).toHaveLength(0);

		// The proposal was abandoned at auction close; re-seed it for the second call.
		await seedActive(u, 1_000_000_000n, 2_000_000_000n);
		const fat = await postSolve(auctionJson(u, "sell", "1000000000", "1990000000", "1"));
		expect(
			fat.solutions,
			"the same proposal against a limit with room for the cut must bid",
		).toHaveLength(1);
	});

	// The cut is checked per proposal, before the winner is picked, so a
	// breach costs us that proposal and not the whole order.
	it("falls back to the runner-up when the best cut breaches", async () => {
		const u = uid("e8");
		// Cut 530_000, score 470_000, delivers 1_998_940_000 — under the limit.
		await seedActive(u, 1_000_000_000n, 2_000_000_000n, 500_000n);
		// Cut 130_000, score 270_000, delivers 1_999_140_078 — over it.
		await seedActive(u, 1_000_000_000n, 1_999_400_000n, 100_000n);

		const tight = await postSolve(auctionJson(u, "sell", "1000000000", "1999000000", "1"));
		expect(tight.solutions, "the runner-up still deserves a bid").toHaveLength(1);
		expect(
			tight.solutions[0]?.trades[0]?.fee,
			"the surviving bid must be the runner-up, not the higher-scoring proposal",
		).toBe("130000");
		expect(tight.solutions[0]?.trades[0]?.executedAmount).toBe("999870000");

		// Same two proposals, a limit with room for both cuts: the fat route
		// wins on score, which is what makes the run above a fallback.
		// The fat proposal was abandoned at auction close; re-seed it.
		await seedActive(u, 1_000_000_000n, 2_000_000_000n, 500_000n);
		const loose = await postSolve(auctionJson(u, "sell", "1000000000", "1990000000", "1"));
		expect(loose.solutions[0]?.trades[0]?.fee).toBe("530000");
	});

	// The driver's settlement budget: simulated gas plus the scoring buffer.
	it("reports the effective gas on the solution", async () => {
		const u = uid("e9");
		await seedActive(u, 1_000_000_000n, 1_000_000_000n);

		const { solutions } = await postSolve(auctionJson(u, "sell", "1000000000", "900000000", "1"));
		expect(solutions[0]?.gas).toBe(Number(CUT_AT_PARITY));
	});

	// An Active proposal with no simulated gas cannot be priced.
	it("skips a proposal that has not been simulated", async () => {
		const u = uid("ea");
		await seedProposal(app.ctx.db, {
			orderUid: u,
			sellAmount: 1_000_000_000n,
			minBuyAmount: 1_000_000_000n,
			quoteBuyAmount: 1_000_000_000n,
			gasLimit: 1_000_000n,
			gasUsed: null,
			estimatedGas: null,
			trampoline: "0x0000000000000000000000000000000000000000" as Address,
		});

		const { solutions } = await postSolve(auctionJson(u, "sell", "1000000000", "900000000", "1"));
		expect(solutions).toHaveLength(0);
	});

	it("does not bid when the surplus token is unpriced", async () => {
		const u = uid("eb");
		await seedActive(u, 1_000_000_000n, 1_000_000_000n);

		// Sell order: the surplus is in the buy token.
		const auction = auctionJson(u, "sell", "1000000000", "900000000", "1");
		auction.tokens[BUY_TOKEN] = { referencePrice: null, availableBalance: "0", trusted: false };
		const { solutions } = await postSolve(auction);
		expect(solutions).toHaveLength(0);
	});

	// The cut is in the sell token, so an unpriced sell token cannot be cut,
	// and bidding without one means paying the gas ourselves.
	it("does not bid when the sell token is unpriced", async () => {
		const u = uid("ec");
		await seedActive(u, 1_000_000_000n, 1_000_000_000n);

		const auction = auctionJson(u, "sell", "1000000000", "900000000", "1");
		auction.tokens[SELL_TOKEN] = { referencePrice: null, availableBalance: "0", trusted: false };
		const { solutions } = await postSolve(auction);
		expect(solutions).toHaveLength(0);
	});

	// Gas equal to surplus scores zero, and zero does not bid.
	it("does not bid when gas exactly equals the surplus", async () => {
		const u = uid("ed");
		// Surplus at parity pricing is 230_000 wei, the same as the gas bill.
		await seedActive(u, 1_000_000_000n, 900_230_000n);

		const { solutions } = await postSolve(auctionJson(u, "sell", "1000000000", "900000000", "1"));
		expect(solutions).toHaveLength(0);
	});

	it("selects best of N proposals", async () => {
		const u = uid("ee");
		await seedActive(u, 1_000n, 920n);
		await seedActive(u, 1_000n, 950n);

		const { solutions } = await postSolve(auctionJson(u, "sell", "1000", "900", "0"));
		expect(solutions).toHaveLength(1);
		// Best proposal has buy_amount=950, which becomes the sell_token price.
		expect(solutions[0]?.prices[SELL_TOKEN]).toBe("950");
	});

	it("records the winning solution for notify attribution", async () => {
		const u = uid("ef");
		// Ensure proposal ids differ from a fresh auction counter.
		await seedProposal(app.ctx.db, { orderUid: uid("fe"), auctionId: 76 });
		const id = await seedActive(u, 1_000n, 950n, 200_000n, 77);

		const auction = auctionJson(u, "sell", "1000", "900", "0");
		auction.id = "77";
		const { solutions } = await postSolve(auction);
		expect(solutions).toHaveLength(1);

		const attributed = [await store.get(app.ctx.db, id)];
		expect(attributed, "a returned solution must be attributable via its proposal id").toHaveLength(
			1,
		);
		expect(attributed[0]?.orderUid).toBe(u);
		expect(solutions[0]?.id).toBe(id);
		const transaction = `0x${"56".repeat(32)}`;
		const notified = await app.internalApp.request("/notify", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				auctionId: "77",
				solutionId: solutions[0]?.id,
				kind: "success",
				transaction,
			}),
		});
		expect(notified.status).toBe(200);
		expect((await store.get(app.ctx.db, id))?.settlementTxHash).toBe(transaction);
	});

	// An Executing proposal is frozen out of /solve — its balances are about
	// to be consumed by the in-flight settlement.
	it("never offers an executing proposal", async () => {
		const u = uid("f1");
		await seedProposal(app.ctx.db, {
			orderUid: u,
			gasUsed: 200_000n,
			estimatedGas: 200_000n,
			trampoline: "0x0000000000000000000000000000000000000000" as Address,
			status: "submitted",
			sellAmount: 1_000n,
			minBuyAmount: 950n,
			quoteBuyAmount: 950n,
			gasLimit: 1_000_000n,
		});

		const auction = auctionJson(u, "sell", "1000", "900", "0");
		// Finish selection promptly when no eligible proposal exists.
		auction.deadline = new Date(Date.now() + 100).toISOString();
		const { solutions } = await postSolve(auction);
		expect(solutions).toHaveLength(0);
	});

	// The driver keys its /notify attribution on solution ids (ADR-0013), so
	// a duplicate would misattribute a settlement.
	it("each order in an auction gets its proposal id as the solution id", async () => {
		const first = uid("f2");
		const second = uid("f3");
		const firstId = await seedActive(first, 1_000n, 950n);
		const secondId = await seedCandidate(app, {
			orderUid: second,
			sellAmount: 2_000n,
			minBuyAmount: 1_900n,
			quoteBuyAmount: 1_900n,
			gasLimit: 1_000_000n,
			gasUsed: 200_000n,
			estimatedGas: 200_000n,
			trampoline: TRAMPOLINE,
		});

		const auction = auctionJson(first, "sell", "1000", "900", "0");
		const secondOrder = {
			...auction.orders[0],
			uid: second,
			sellAmount: "2000",
			fullSellAmount: "2000",
			buyAmount: "1800",
			fullBuyAmount: "1800",
		};
		auction.orders = [auction.orders[0], secondOrder];

		const { solutions } = await postSolve(auction);
		expect(new Set(solutions.map((s) => s.id)).size).toBe(2);
		expect(solutions, "each order must be scored on its own").toHaveLength(2);
		expect(
			solutions.map((s) => s.id),
			"ids must be distinct — the driver attributes notifications by them",
		).toEqual([firstId, secondId]);

		// Each solution must carry the amounts of its own order, not the other's.
		expect(solutions[0]?.trades[0]?.executedAmount).toBe("1000");
		expect(solutions[1]?.trades[0]?.executedAmount).toBe("2000");
	});

	// The encoder itself is covered in @byos/common; what was not covered is
	// the buildSolution call site feeding it. A reference encoding built from
	// explicitly-correct arguments catches swapped tokens or a wrong target.
	it("a solution wraps the route in the two trampoline interactions", async () => {
		const u = uid("f4");
		const route = [
			{
				target: `0x${"33".repeat(20)}` as Address,
				value: 0n,
				callData: "0x095ea7b3deadbeef" as Hex,
			},
			{
				target: `0x${"44".repeat(20)}` as Address,
				value: 7n,
				callData: "0x128acb08cafe" as Hex,
			},
		];
		const signature = `0x${"11".repeat(65)}` as Hex;
		await seedCandidate(app, {
			orderUid: u,
			sellToken: SELL_TOKEN,
			buyToken: BUY_TOKEN,
			sellAmount: 1_000n,
			minBuyAmount: 950n,
			quoteBuyAmount: 950n,
			gasLimit: 1_000_000n,
			gasUsed: 200_000n,
			estimatedGas: 200_000n,
			trampoline: TRAMPOLINE,
			interactions: route,
			signature,
			nonce: 999n,
		});

		const { solutions } = await postSolve(auctionJson(u, "sell", "1000", "900", "0"));
		const interactions = solutions[0]?.interactions;
		expect(
			interactions,
			"transfer then execute, and nothing else (contracts ADR-0003)",
		).toHaveLength(2);

		const [expectedTransfer, expectedExecute] = encodeTrampolineInteractions(
			TRAMPOLINE,
			{
				orderUidHash: keccak256(u as Hex),
				sellToken: SELL_TOKEN,
				buyToken: BUY_TOKEN,
				sellAmount: 1_000n,
				minBuyAmount: 950n,
				quoteBuyAmount: 950n,
				gasLimit: 1_000_000n,
				validUntil: 2n ** 40n,
				nonce: 999n,
			},
			route,
			signature,
		);

		// 1. sellToken.transfer(trampoline, sellAmount)
		expect(interactions?.[0]?.target.toLowerCase()).toBe(expectedTransfer.target.toLowerCase());
		expect(interactions?.[0]?.callData).toBe(expectedTransfer.callData);
		expect(interactions?.[0]?.internalize, "internalizing would skip the funding transfer").toBe(
			false,
		);
		// 2. trampoline.execute(proposal, route, sellToken, buyToken, signature)
		expect(interactions?.[1]?.target.toLowerCase()).toBe(expectedExecute.target.toLowerCase());
		expect(interactions?.[1]?.callData).toBe(expectedExecute.callData);
	});

	// A proposal only reaches /solve unresolved if the validator accepted it
	// without deriving the trampoline. It has to cost us the bid rather than
	// emit a solution whose transfer goes nowhere.
	it("a proposal without a resolved trampoline is not offered", async () => {
		const u = uid("f5");
		await seedProposal(app.ctx.db, {
			orderUid: u,
			sellAmount: 1_000n,
			minBuyAmount: 950n,
			quoteBuyAmount: 950n,
			gasLimit: 1_000_000n,
			gasUsed: 200_000n,
			estimatedGas: 200_000n,
			trampoline: null,
		});

		const { solutions } = await postSolve(auctionJson(u, "sell", "1000", "900", "0"));
		expect(solutions, "a proposal with no trampoline must not be bid").toHaveLength(0);
	});
});

describe("signed execution allowance pricing", () => {
	it.each(["sell", "buy"] as const)(
		"prices estimated gas for a %s order while preserving raw driver gas and history",
		async (kind) => {
			const orderUid = uid(kind === "sell" ? "91" : "92");
			const id = await seedCandidate(app, {
				orderUid,
				sellAmount: 10_000_000n,
				minBuyAmount: 10_000_000n,
				quoteBuyAmount: 10_000_000n,
				gasUsed: 200_000n,
				estimatedGas: 1_100_000n,
			});
			const { solutions } = await postSolve(
				auctionJson(orderUid, kind, "12000000", "5000000", "1"),
			);
			expect(solutions).toHaveLength(1);
			expect(solutions[0]?.id).toBe(id);
			expect(solutions[0]?.trades[0]).toMatchObject({ fee: "1130000" });
			expect(solutions[0]?.gas).toBe(230_000);
			expect(await store.get(app.ctx.db, id)).toMatchObject({
				gasUsed: 200_000n,
				estimatedGas: 1_100_000n,
			});
			const transaction = `0x${"93".repeat(32)}`;
			const notified = await app.internalApp.request("/notify", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ auctionId: "1", solutionId: id, kind: "success", transaction }),
			});
			expect(notified.status).toBe(200);
			expect(await store.getIncludingLog(app.ctx.db, id)).toMatchObject({
				status: "settled",
				gasUsed: 200_000n,
				estimatedGas: 1_100_000n,
			});
		},
	);
	it("prefers the tighter allowance when output and raw simulation gas are identical", async () => {
		const orderUid = uid("94");
		const base = {
			orderUid,
			sellAmount: 10_000_000n,
			minBuyAmount: 10_000_000n,
			quoteBuyAmount: 10_000_000n,
			gasUsed: 200_000n,
		};
		const wide = await seedCandidate(app, { ...base, estimatedGas: 1_100_000n });
		const tight = await seedCandidate(app, { ...base, gasLimit: 110_000n, estimatedGas: 210_000n });
		const { solutions } = await postSolve(
			auctionJson(orderUid, "sell", "10000000", "5000000", "1"),
		);
		expect(solutions.map((s) => s.id)).toEqual([tight]);
		expect(solutions[0]?.trades[0]).toMatchObject({ fee: "240000" });
		expect(await store.getIncludingLog(app.ctx.db, wide)).toMatchObject({
			gasUsed: 200_000n,
			estimatedGas: 1_100_000n,
			status: "rejected",
		});
	});
	it("filters a bid whose allowance-based cut exceeds the user's limit", async () => {
		const orderUid = uid("95");
		await seedCandidate(app, {
			orderUid,
			sellAmount: 1_000_000n,
			minBuyAmount: 1_000_000n,
			quoteBuyAmount: 1_000_000n,
			gasUsed: 100_000n,
			estimatedGas: 1_100_000n,
		});
		const { solutions } = await postSolve(auctionJson(orderUid, "sell", "1000000", "500000", "1"));
		expect(solutions).toEqual([]);
	});
});

async function gasPolicyApp(balance: () => bigint) {
	let validator: SimulationValidator;
	const testApp = await createTestApp({
		minCollateral: 200_000n,
		collateralRatioBps: 0n,
		validator: { validate: (proposal) => validator.validate(proposal), cachedBalance: balance },
	});
	const orderUid = uid("a7") as Hex;
	const amount = 10_000_000n;
	const sale = { orderUid, sellAmount: amount, minBuyAmount: amount, quoteBuyAmount: amount };
	const chain = {
		getCode: async () => "0x6000",
		getBlockNumber: async () => 1000n,
		readContract: async () => TRAMPOLINE,
		request: async () => [
			{
				calls: [
					{
						status: "0x1",
						gasUsed: "0x30d40",
						returnData: "0x",
						logs: [
							{
								address: TRAMPOLINE,
								topics: encodeEventTopics({
									abi: TrampolineAbi,
									eventName: "TokenSwept",
									args: { _token: BUY_TOKEN },
								}),
								data: encodeAbiParameters([{ type: "uint256" }], [amount]),
							},
							{
								address: TRAMPOLINE,
								topics: encodeEventTopics({
									abi: TrampolineAbi,
									eventName: "Executed",
									args: { _orderUidHash: keccak256(orderUid) },
								}),
								data: encodeAbiParameters(
									[
										{ type: "uint256" },
										{ type: "uint256" },
										{ type: "uint256" },
										{ type: "uint256" },
									],
									[amount, amount, amount, 100_000n],
								),
							},
						],
					},
				],
			},
		],
	} as unknown as PublicClient;
	validator = new SimulationValidator(
		chain,
		TRAMPOLINE,
		TRAMPOLINE,
		TRAMPOLINE,
		0n,
		0n,
		0n,
		0n,
		200_000n,
		(address) => store.fetchInflightDataBySubSolver(testApp.ctx.db, address),
		undefined,
		undefined,
		async () => balance(),
	);
	function setAuction() {
		_setLocalAuctionState({
			auctionId: 1,
			gasPrice: 1n,
			prices: new Map([
				[SELL_TOKEN, 10n ** 18n],
				[BUY_TOKEN, 10n ** 18n],
			]),
			orders: new Map([
				[
					orderUid,
					{
						order: {
							sellToken: SELL_TOKEN,
							buyToken: BUY_TOKEN,
							receiver: SELL_TOKEN,
							sellAmount: amount,
							buyAmount: amount / 2n,
							validTo: 4294967295,
							appData: `0x${"00".repeat(32)}`,
							feeAmount: 0n,
							kind: OrderKind.SELL,
							partiallyFillable: false,
							signingScheme: SigningScheme.Eip712,
							signature: "0x",
						},
						preInteractions: [],
						postInteractions: [],
						erc20Balances: true,
						status: OrderStatus.OPEN,
					},
				],
			]),
		});
	}
	return {
		...testApp,
		orderUid,
		submit: async (gasLimit: bigint, signer = SIGNER_ACCOUNT) =>
			(
				await signAndSubmitProposal(
					testApp.publicApp,
					{ ...sale, gasLimit },
					{ signer, setAuction },
				)
			).response,
	};
}

it("persists the submitted allowance and uses it for selection, gas cut and admission", async () => {
	let balance = 2_000_000n;
	const fixture = await gasPolicyApp(() => balance);
	try {
		const wide = await fixture.submit(1_000_000n);
		const tight = await fixture.submit(110_000n);
		expect(wide.status, await wide.clone().text()).toBe(200);
		expect(tight.status).toBe(200);
		const { id: tightId } = (await tight.json()) as { id: number };
		const response = await fixture.internalApp.request("/solve", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(auctionJson(fixture.orderUid, "sell", "10000000", "5000000", "1")),
		});
		expect(response.status).toBe(200);
		const { solutions } = (await response.json()) as SolveResponse;
		expect(solutions.map((solution) => solution.id)).toEqual([tightId]);
		expect(solutions[0]?.trades[0]).toMatchObject({ fee: "240000" });
		expect(solutions[0]?.gas).toBe(230_000);
		expect(await store.get(fixture.ctx.db, tightId)).toMatchObject({
			gasLimit: 110_000n,
			gasUsed: 200_000n,
			estimatedGas: 210_000n,
		});

		balance = 240_000n;
		const blocked = await fixture.submit(1_000_000n, OTHER_SIGNER_ACCOUNT);
		expect(await blocked.json()).toMatchObject({
			kind: "ProposalRejected",
			description: "ExposureCapExceeded",
		});
		expect((await fixture.submit(110_000n, OTHER_SIGNER_ACCOUNT)).status).toBe(200);
	} finally {
		await fixture.ctx.cleanup();
	}
});

it("blocks admission against pending debt before the unchanged Escrow balance is debited", async () => {
	const fixture = await gasPolicyApp(() => 250_000n);
	try {
		const initial = await fixture.submit(110_000n);
		expect(initial.status, await initial.clone().text()).toBe(200);
		const transaction: Hex = `0x${"7e".repeat(32)}`;
		const reverted = await seedProposal(fixture.ctx.db, {
			orderUid: uid("7e"),
			subSolver: SIGNER_ACCOUNT.address,
			status: "settleFailed",
			rejectionReason: "SettlementReverted",
			settlementTxHash: transaction,
			settlementPenaltyCap: 20_000n,
		});
		const signDebit = vi.fn<PenaltyWorkerConfig["operator"]["signDebit"]>();
		await runRevertDebits(
			{
				db: fixture.ctx.db,
				minCollateral: 200_000n,
				collateralRatioBps: 0n,
				workerId: "collector",
				logger: {
					error: vi.fn(),
					info: vi.fn(),
					warn: vi.fn(),
				} as unknown as PenaltyWorkerConfig["logger"],
				onAuditEvent: () => {},
				operator: {
					settlementCost: async () => 0n,
					effectiveBalance: async () => 250_000n,
					readExecutedDelta: async () => 0n,
					signDebit,
					broadcastSignedDebit: vi.fn(),
					debitOutcome: async () => null,
				},
			},
			new Map(),
		);
		expect(signDebit).not.toHaveBeenCalled();
		expect(await store.getIncludingLog(fixture.ctx.db, reverted)).toMatchObject({
			penaltyTxHash: null,
		});
		expect(await pendingPenaltyBalance(fixture.ctx.db, SIGNER_ACCOUNT.address)).toBe(20_000n);
		const blocked = await fixture.submit(110_000n);
		expect(await blocked.json()).toMatchObject({
			kind: "ProposalRejected",
			description: "ExposureCapExceeded",
		});
		expect((await fixture.submit(110_000n, OTHER_SIGNER_ACCOUNT)).status).toBe(200);
	} finally {
		await fixture.ctx.cleanup();
	}
});
