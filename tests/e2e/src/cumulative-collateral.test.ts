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
	collectSubmissions,
	getProposal,
	submitProposalInAuction,
} from "./helpers/byos.js";
import { CONTRACTS } from "./helpers/config.js";
import { closeDb, proposalAuctionId } from "./helpers/db.js";
import { effectiveBalance } from "./helpers/escrow.js";
import { exactProposal, placeSellOrder, quote, restoreFixtureTokens } from "./helpers/financial.js";
import { CAPPED_ESCROW, E2E_FIXTURES, fixtureWallet } from "./helpers/fixtures.js";
import { inFreshAuction } from "./helpers/mining.js";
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
	await cancelProposals(cappedWallet, cappedProposals);
	await cancelProposals(fallbackWallet, fallbackProposals);
	await cancelOrders(fixtureWallet(CAPPED.trader), orders);
	await closeDb();
});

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
		orders.push(usdcOrder);
		const wethOrder = await placeSellOrder(
			CAPPED.trader,
			CONTRACTS.weth,
			CONTRACTS.usdc,
			WETH_SELL,
		);
		orders.push(wethOrder);

		const routes = [
			{ uid: usdcOrder, sell: CONTRACTS.usdc, buy: CONTRACTS.weth, amount: USDC_SELL },
			{ uid: wethOrder, sell: CONTRACTS.weth, buy: CONTRACTS.usdc, amount: WETH_SELL },
		];
		const quotes = await Promise.all(
			routes.map(async (route) => ({
				...route,
				best: await quote(route.sell, route.buy, route.amount),
			})),
		);
		const bids = await inFreshAuction(orders, () =>
			collectSubmissions(
				quotes.flatMap(({ uid, sell, buy, amount, best }) =>
					[
						{ fixture: CAPPED, wallet: cappedWallet, buyAmount: best, cleanup: cappedProposals },
						{
							fixture: FALLBACK,
							wallet: fallbackWallet,
							buyAmount: (best * 9995n) / 10000n,
							cleanup: fallbackProposals,
						},
					].map(async ({ fixture, wallet, buyAmount, cleanup }) => {
						const proposal = exactProposal(
							fixture.subSolver,
							uid,
							sell,
							buy,
							amount,
							buyAmount,
							GAS_LIMIT,
						);
						const { id, response } = await submitProposalInAuction(proposal, timing);
						if (!response.ok) throw new Error(await response.text());
						return { id, uid, wallet, capped: fixture === CAPPED, cleanup };
					}),
				),
				({ id, cleanup }) => cleanup.push(id),
			),
		);
		const outcomes = await Promise.all(
			bids.map(async ({ id, uid, wallet, capped }) => ({
				id,
				uid,
				wallet,
				capped,
				proposal: await waitForOutcome(wallet, id),
				auctionId: await proposalAuctionId(id),
			})),
		);
		const auctionIds = new Set(outcomes.map((outcome) => outcome.auctionId));
		expect(auctionIds.size).toBe(1);
		expect(auctionIds).not.toContain(null);

		const selected = outcomes.filter(({ proposal }) => BID_OR_LATER.includes(proposal.status));
		expect(selected.map(({ capped }) => capped).sort()).toEqual([false, true]);
		expect(new Set(selected.map(({ uid }) => uid))).toEqual(new Set(orders));
		for (const { proposal } of outcomes.filter((outcome) => !selected.includes(outcome))) {
			expect(proposal).toMatchObject({ status: "rejected", rejectionReason: "SubsolverOutbid" });
		}

		// Wait for the driver's settlement before another test quotes the pool.
		await expect
			.poll(
				async () =>
					Promise.all(selected.map(({ wallet, id }) => getProposal(wallet, id))).then((proposals) =>
						proposals.map((proposal) => proposal.status),
					),
				{ timeout: 90_000, interval: 500 },
			)
			.toContain("settled");
		timing("a bid settled");
	});
});
