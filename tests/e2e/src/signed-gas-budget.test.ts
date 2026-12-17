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
import { decodeEventLog, type Hex, keccak256, parseAbi } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	cancelProposals,
	getProposal,
	signAndSubmitProposal,
	submitProposalInAuction,
	waitForProposalStatus,
} from "./helpers/byos.js";
import { publicClient } from "./helpers/clients.js";
import { CONTRACTS } from "./helpers/config.js";
import { exactProposal, placeSellOrder, quote, restoreFixtureTokens } from "./helpers/financial.js";
import { E2E_FIXTURES, fixtureWallet } from "./helpers/fixtures.js";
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

const TRAMPOLINE_EVENTS = parseAbi([
	"event Executed(bytes32 indexed _orderUidHash, uint256 _delta, uint256 _floor, uint256 _ceiling, uint256 _gasUsed)",
]);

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
		let buyAmount = await quote(CONTRACTS.usdc, CONTRACTS.weth, SELL_AMOUNT);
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

		const loose = await signAndSubmitProposal(
			{
				...route(TIGHT.subSolver, TIGHT_LIMIT),
				minBuyAmount: (buyAmount * 99n) / 100n,
			},
			{ returnFailure: true },
		);
		expect(await inlineRejection(loose.response)).toBe("ProposedSlippageOutrange");
		timing("minimum below the quote rejected");

		// Tight first: whether or not the generous route reaches the same auction,
		// the tight route is the one BYOS bids.
		// Re-quote: the pool may have moved during the rejections above.
		buyAmount = await quote(CONTRACTS.usdc, CONTRACTS.weth, SELL_AMOUNT);
		const tight = await signAndSubmitProposal(route(TIGHT.subSolver, TIGHT_LIMIT));
		const generous = await signAndSubmitProposal(route(GENEROUS.subSolver, GENEROUS_LIMIT));
		tightProposals.push(tight.id);
		generousProposals.push(generous.id);
		timing(`tight ${tight.id} and generous ${generous.id} admitted`);

		const tightEstimate = BigInt(
			String((await getProposal(tightWallet, tight.id)).estimatedGas ?? "0"),
		);
		const generousEstimate = BigInt(
			String((await getProposal(generousWallet, generous.id)).estimatedGas ?? "0"),
		);
		expect(tightEstimate).toBeGreaterThan(0n);
		expect(tightEstimate).toBeLessThanOrEqual(TIGHT_LIMIT * 2n);
		const unusedAllowanceGap = generousEstimate - tightEstimate - (GENEROUS_LIMIT - TIGHT_LIMIT);
		expect(unusedAllowanceGap < 0n ? -unusedAllowanceGap : unusedAllowanceGap).toBeLessThanOrEqual(
			SIMULATION_TOLERANCE,
		);

		const settled = await waitForProposalStatus(tightWallet, tight.id, ["settled"], 90_000);
		timing(`tight route settled in ${String(settled.settlementTxHash)}`);
		const loser = await getProposal(generousWallet, generous.id);
		expect(loser.status).not.toBe("settled");
		expect(loser.status).not.toBe("submitted");

		const receipt = await publicClient.getTransactionReceipt({
			hash: settled.settlementTxHash as Hex,
		});
		const executed = receipt.logs.flatMap((log) => {
			try {
				return [decodeEventLog({ abi: TRAMPOLINE_EVENTS, data: log.data, topics: log.topics })];
			} catch {
				return [];
			}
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
