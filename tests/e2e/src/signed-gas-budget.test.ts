/**
 * The signed gas limit is the sub-solver's gas budget (ADR-0028).
 *
 * On one order, the same route is proposed four ways:
 *   - a limit below what execute measures, which fails simulation;
 *   - a minimum below the quote, which the zero-slippage policy rejects;
 *   - a tight limit and a generous limit, from two sub-solvers.
 * BYOS prices each route at its whole signed allowance, so the two admitted
 * routes differ by exactly the unused allowance, and the tight route wins.
 */
import { TrampolineAbi } from "@byos/common";
import { type Hex, keccak256, parseEventLogs } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	cancelProposals,
	collectSubmissions,
	getProposal,
	submitProposalInAuction,
	waitForProposalStatus,
} from "./helpers/byos.js";
import { publicClient } from "./helpers/clients.js";
import { CONTRACTS } from "./helpers/config.js";
import { closeDb, proposalAuctionId } from "./helpers/db.js";
import { exactProposal, placeSellOrder, quote, restoreFixtureTokens } from "./helpers/financial.js";
import { E2E_FIXTURES, fixtureWallet } from "./helpers/fixtures.js";
import { inFreshAuction } from "./helpers/mining.js";
import { cancelOrders } from "./helpers/orderbook.js";
import { assertE2ePrerequisites } from "./helpers/prerequisites.js";
import { createTimingLog } from "./helpers/timing.js";

const TIGHT = E2E_FIXTURES.financialGasTight;
const GENEROUS = E2E_FIXTURES.financialGasGenerous;
const SELL_AMOUNT = 1_000_000_000n;
/** Below the ~100k gas the route's execute call measures. */
const TOO_SMALL_LIMIT = 50_000n;
const TIGHT_LIMIT = 250_000n;
const GENEROUS_LIMIT = 3_000_000n;
/** The two simulations run on different Trampoline instances. */
const SIMULATION_TOLERANCE = 10_000n;

const tightWallet = fixtureWallet(TIGHT.subSolver);
const generousWallet = fixtureWallet(GENEROUS.subSolver);
const orders: string[] = [];
const tightProposals: number[] = [];
const generousProposals: number[] = [];

beforeAll(async () => {
	await restoreFixtureTokens(TIGHT);
	await assertE2ePrerequisites(TIGHT);
	await assertE2ePrerequisites(GENEROUS);
});

afterAll(async () => {
	await cancelProposals(tightWallet, tightProposals);
	await cancelProposals(generousWallet, generousProposals);
	await cancelOrders(fixtureWallet(TIGHT.trader), orders);
	await closeDb();
});

async function inlineRejection(response: Response): Promise<string | undefined> {
	expect(response.status).toBe(400);
	const body = (await response.clone().json()) as { kind: string; description?: string };
	expect(body.kind).toBe("ProposalRejected");
	return body.description;
}

describe("signed gas budget", () => {
	it("rejects an undersized limit and loose slippage, and ranks routes by their signed allowance", {
		timeout: 180_000,
	}, async () => {
		const timing = createTimingLog("signed gas budget");
		const orderUid = await placeSellOrder(
			TIGHT.trader,
			CONTRACTS.usdc,
			CONTRACTS.weth,
			SELL_AMOUNT,
		);
		orders.push(orderUid);
		const buyAmount = await quote(CONTRACTS.usdc, CONTRACTS.weth, SELL_AMOUNT);
		const route = (subSolver: typeof TIGHT.subSolver, gasLimit: bigint) =>
			exactProposal(
				subSolver,
				orderUid,
				CONTRACTS.usdc,
				CONTRACTS.weth,
				SELL_AMOUNT,
				buyAmount,
				gasLimit,
			);

		const tooSmall = await submitProposalInAuction(route(TIGHT.subSolver, TOO_SMALL_LIMIT), timing);
		expect(await inlineRejection(tooSmall.response)).toBe("SimFailed");
		timing("undersized gas limit rejected");

		const loose = await submitProposalInAuction(
			{
				...route(TIGHT.subSolver, TIGHT_LIMIT),
				minBuyAmount: (buyAmount * 99n) / 100n,
			},
			timing,
		);
		expect(await inlineRejection(loose.response)).toBe("ProposedSlippageOutrange");
		timing("minimum below the quote rejected");

		await inFreshAuction([orderUid], () =>
			collectSubmissions(
				[
					{ proposal: route(TIGHT.subSolver, TIGHT_LIMIT), cleanup: tightProposals },
					{ proposal: route(GENEROUS.subSolver, GENEROUS_LIMIT), cleanup: generousProposals },
				].map(async ({ proposal, cleanup }) => {
					const { id, response } = await submitProposalInAuction(proposal, timing);
					if (!response.ok) throw new Error(await response.text());
					return { id, cleanup };
				}),
				({ id, cleanup }) => cleanup.push(id),
			),
		);
		const [tight] = tightProposals;
		const [generous] = generousProposals;
		if (!tight || !generous) throw new Error("Expected both bids to be admitted");

		const tightEstimate = BigInt(
			String((await getProposal(tightWallet, tight)).estimatedGas ?? "0"),
		);
		const generousEstimate = BigInt(
			String((await getProposal(generousWallet, generous)).estimatedGas ?? "0"),
		);
		expect(tightEstimate).toBeGreaterThan(0n);
		expect(tightEstimate).toBeLessThanOrEqual(TIGHT_LIMIT * 2n);
		const unusedAllowanceGap = generousEstimate - tightEstimate - (GENEROUS_LIMIT - TIGHT_LIMIT);
		expect(unusedAllowanceGap < 0n ? -unusedAllowanceGap : unusedAllowanceGap).toBeLessThanOrEqual(
			SIMULATION_TOLERANCE,
		);

		const settled = await waitForProposalStatus(tightWallet, tight, ["settled"], 90_000);
		timing(`tight route settled in ${String(settled.settlementTxHash)}`);
		expect(await getProposal(generousWallet, generous)).toMatchObject({
			status: "rejected",
			rejectionReason: "SubsolverOutbid",
		});
		const [tightAuction, generousAuction] = await Promise.all([
			proposalAuctionId(tight),
			proposalAuctionId(generous),
		]);
		expect(tightAuction).not.toBeNull();
		expect(generousAuction).toBe(tightAuction);

		const { settlementTxHash, trampoline } = settled;
		if (typeof settlementTxHash !== "string" || typeof trampoline !== "string")
			throw new Error("Settled proposal is missing its transaction hash or Trampoline");
		const receipt = await publicClient.getTransactionReceipt({ hash: settlementTxHash as Hex });
		const executed = parseEventLogs({
			abi: TrampolineAbi,
			eventName: "Executed",
			logs: receipt.logs.filter((log) => log.address.toLowerCase() === trampoline.toLowerCase()),
		});
		expect(executed).toHaveLength(1);
		const event = executed[0];
		if (!event) throw new Error("unreachable");
		expect(event.args._orderUidHash).toBe(keccak256(orderUid as Hex));
		expect(event.args._gasUsed).toBeGreaterThan(TOO_SMALL_LIMIT);
		expect(event.args._gasUsed).toBeLessThanOrEqual(TIGHT_LIMIT);
		// Zero slippage: the signed floor and ceiling are both the quote.
		expect(event.args._floor).toBe(buyAmount);
		expect(event.args._ceiling).toBe(buyAmount);
		expect(event.args._delta).toBeGreaterThanOrEqual(event.args._floor);
	});
});
