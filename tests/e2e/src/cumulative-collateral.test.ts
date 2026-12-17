/**
 * /solve only bids a sub-solver's routes while its collateral covers all of
 * them together.
 *
 * Sub-solver X holds 0.016 ETH: enough for one penalty cap (0.01 ETH, plus
 * gas) but not two. X proposes the best route on two orders; Y proposes a
 * slightly worse route on both. Each X route passes admission alone, since
 * admission only counts bids already submitted. In a single /solve, BYOS must
 * bid X on one order and fall back to Y on the other.
 *
 * The orders trade in opposite directions on the same pool, so whichever
 * settles first only improves the other's price and neither reverts.
 * Mining pauses while the proposals are admitted, so all four reach the same
 * /solve.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	cancelProposals,
	getProposal,
	signAndSubmitProposal,
	waitForProposalStatus,
} from "./helpers/byos.js";
import { CONFIG, CONTRACTS } from "./helpers/config.js";
import { closeDb, proposalAuctionId } from "./helpers/db.js";
import { effectiveBalance } from "./helpers/escrow.js";
import { exactProposal, placeSellOrder, quote, restoreFixtureTokens } from "./helpers/financial.js";
import { CAPPED_ESCROW, E2E_FIXTURES, fixtureWallet } from "./helpers/fixtures.js";
import { mine, pauseMining, resumeMining } from "./helpers/mining.js";
import { cancelOrders } from "./helpers/orderbook.js";
import { assertE2ePrerequisites } from "./helpers/prerequisites.js";
import { createTimingLog } from "./helpers/timing.js";

const CAPPED = E2E_FIXTURES.financialCollateralCapped;
const FALLBACK = E2E_FIXTURES.financialCollateralFallback;
/** ~33 ETH of USDC: its penalty cap is the full 0.01 ETH MIN_COLLATERAL. */
const USDC_SELL = 100_000_000_000n;
/** 30 WETH: also capped at 0.01 ETH. */
const WETH_SELL = 30n * 10n ** 18n;
const GAS_LIMIT = 300_000n;
const BID_OR_LATER = ["submitted", "settled", "settleFailed", "penalized", "lost"];

const cappedWallet = fixtureWallet(CAPPED.subSolver);
const fallbackWallet = fixtureWallet(FALLBACK.subSolver);
const orders: string[] = [];
const cappedProposals: number[] = [];
const fallbackProposals: number[] = [];

beforeAll(async () => {
	await restoreFixtureTokens(CAPPED);
	await assertE2ePrerequisites(CAPPED);
	await assertE2ePrerequisites(FALLBACK);
});

afterAll(async () => {
	await resumeMining();
	await cancelProposals(cappedWallet, cappedProposals);
	await cancelProposals(fallbackWallet, fallbackProposals);
	await cancelOrders(fixtureWallet(CAPPED.trader), orders);
	await closeDb();
});

async function waitForAuctionWith(uids: string[], maxWaitMs = 30_000): Promise<number> {
	const deadline = Date.now() + maxWaitMs;
	while (Date.now() < deadline) {
		const response = await fetch(`${CONFIG.orderbookUrl}/api/v1/auction`);
		const auction = (await response.json()) as { id: number; orders: { uid: string }[] };
		const present = new Set(auction.orders.map((order) => order.uid.toLowerCase()));
		if (uids.every((uid) => present.has(uid.toLowerCase()))) return auction.id;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error(`Orders ${uids.join(", ")} did not share an auction within ${maxWaitMs}ms`);
}

async function waitForOutcome(wallet: typeof cappedWallet, id: number, maxWaitMs = 60_000) {
	const deadline = Date.now() + maxWaitMs;
	while (Date.now() < deadline) {
		const proposal = await getProposal(wallet, id);
		if (proposal.status !== "candidate") return proposal;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error(`Proposal ${id} stayed a candidate for ${maxWaitMs}ms`);
}

describe("cumulative collateral at /solve", () => {
	it("bids an under-collateralized sub-solver on one order and the runner-up on the other", {
		timeout: 180_000,
	}, async () => {
		const timing = createTimingLog("cumulative collateral");
		expect(await effectiveBalance(CAPPED.subSolver.address)).toBe(CAPPED_ESCROW);

		const usdcOrder = await placeSellOrder(
			CAPPED.trader,
			CONTRACTS.usdc,
			CONTRACTS.weth,
			USDC_SELL,
		);
		const wethOrder = await placeSellOrder(
			CAPPED.trader,
			CONTRACTS.weth,
			CONTRACTS.usdc,
			WETH_SELL,
		);
		orders.push(usdcOrder, wethOrder);
		const auctionId = await waitForAuctionWith([usdcOrder, wethOrder]);
		timing(`both orders in auction ${auctionId}; pausing mining`);

		const routes = [
			{ uid: usdcOrder, sell: CONTRACTS.usdc, buy: CONTRACTS.weth, amount: USDC_SELL },
			{ uid: wethOrder, sell: CONTRACTS.weth, buy: CONTRACTS.usdc, amount: WETH_SELL },
		];
		let ids: { capped: number; fallback: number; uid: string }[];
		await pauseMining();
		try {
			ids = await Promise.all(
				routes.map(async (route) => {
					const best = await quote(route.sell, route.buy, route.amount);
					const worse = (best * 9995n) / 10000n;
					const [capped, fallback] = await Promise.all([
						signAndSubmitProposal(
							exactProposal(
								CAPPED.subSolver,
								route.uid,
								route.sell,
								route.buy,
								route.amount,
								best,
								GAS_LIMIT,
							),
						),
						signAndSubmitProposal(
							exactProposal(
								FALLBACK.subSolver,
								route.uid,
								route.sell,
								route.buy,
								route.amount,
								worse,
								GAS_LIMIT,
							),
						),
					]);
					cappedProposals.push(capped.id);
					fallbackProposals.push(fallback.id);
					return { capped: capped.id, fallback: fallback.id, uid: route.uid };
				}),
			);
			timing(`admitted ${JSON.stringify(ids)}; resuming mining`);
		} finally {
			await resumeMining();
		}
		await mine();

		const outcomes = await Promise.all(
			ids.map(async (pair) => ({
				uid: pair.uid,
				capped: { id: pair.capped, ...(await waitForOutcome(cappedWallet, pair.capped)) },
				fallback: { id: pair.fallback, ...(await waitForOutcome(fallbackWallet, pair.fallback)) },
			})),
		);
		timing(`outcomes ${JSON.stringify(outcomes.map((o) => [o.capped.status, o.fallback.status]))}`);

		// X is bid exactly once; Y takes the order X could not cover.
		const cappedWins = outcomes.filter((o) => BID_OR_LATER.includes(o.capped.status));
		const cappedLosses = outcomes.filter((o) => !BID_OR_LATER.includes(o.capped.status));
		expect(cappedWins).toHaveLength(1);
		expect(cappedLosses).toHaveLength(1);
		const [won] = cappedWins;
		const [fellBack] = cappedLosses;
		if (!won || !fellBack) throw new Error("unreachable");

		expect(won.fallback).toMatchObject({ status: "rejected", rejectionReason: "SubsolverOutbid" });
		expect(fellBack.capped).toMatchObject({
			status: "rejected",
			rejectionReason: "SubsolverOutbid",
		});
		expect(BID_OR_LATER).toContain(fellBack.fallback.status);

		// All four were admitted for the same auction. Every /solve flushes the
		// candidates it saw, so a single /solve weighed them together.
		const auctions = await Promise.all(
			outcomes.flatMap((o) => [proposalAuctionId(o.capped.id), proposalAuctionId(o.fallback.id)]),
		);
		expect(new Set(auctions).size).toBe(1);
		expect(auctions[0]).not.toBeNull();
		timing(`all four admitted for auction ${auctions[0]}`);

		// The driver executes one of the two bids. Let that swap land so later
		// test files quote an unmoving pool; the other is never executed, and
		// afterAll cancels its order.
		await Promise.any([
			waitForProposalStatus(cappedWallet, won.capped.id, ["settled"], 90_000),
			waitForProposalStatus(fallbackWallet, fellBack.fallback.id, ["settled"], 90_000),
		]);
		timing("a bid settled");
	});
});
