/**
 * A settlement that reverts on-chain is charged to the sub-solver exactly once.
 *
 * The route signs its exact quote as the output floor (v1 zero slippage). After
 * mining pauses before admission, a WETH purchase can be mined ahead of the
 * driver's settlement, causing the route to revert on-chain.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cancelProposals, submitProposalInAuction, waitForProposalStatus } from "./helpers/byos.js";
import { deployerWallet, publicClient } from "./helpers/clients.js";
import { ACCOUNTS, CONTRACTS } from "./helpers/config.js";
import {
	closeDb,
	debitOperationByHash,
	penaltyEntries,
	settlementPenaltyCap,
} from "./helpers/db.js";
import { debitsSince, effectiveBalance, waitForDebits } from "./helpers/escrow.js";
import {
	exactProposal,
	placeSellOrder,
	prepareMarketMover,
	quote,
	restoreFixtureTokens,
	sendWethBuy,
} from "./helpers/financial.js";
import { E2E_FIXTURES, fixtureWallet } from "./helpers/fixtures.js";
import { revertNextSettlement } from "./helpers/mining.js";
import { cancelOrders, depositToEscrow } from "./helpers/orderbook.js";
import { assertE2ePrerequisites } from "./helpers/prerequisites.js";
import { createTimingLog } from "./helpers/timing.js";

const FIXTURE = E2E_FIXTURES.financialRevert;
// ~10 ETH of USDC: its penalty cap alone (4 bps) exceeds the MIN_COLLATERAL / 5
// collection threshold, so the penalty is collected without waiting for more.
const SELL_AMOUNT = 30_000_000_000n;
const WETH_BUY = 20_000_000_000n;
const OPERATOR_GAS_FLOOR = 150_000n;
const PENALTY_TICK_MS = 2_000;

const orders: string[] = [];
const proposals: number[] = [];
const subSolverWallet = fixtureWallet(FIXTURE.subSolver);

beforeAll(async () => {
	await restoreFixtureTokens(FIXTURE);
	await assertE2ePrerequisites(FIXTURE);
	await prepareMarketMover(WETH_BUY);
});

afterAll(async () => {
	await cancelProposals(subSolverWallet, proposals);
	await cancelOrders(fixtureWallet(FIXTURE.trader), orders);
	const balance = await effectiveBalance(FIXTURE.subSolver.address);
	if (balance < FIXTURE.seedEscrow)
		await depositToEscrow(
			deployerWallet,
			publicClient,
			FIXTURE.subSolver.address,
			FIXTURE.seedEscrow - balance,
		);
	await closeDb();
});

describe("reverted settlement penalty", () => {
	it("charges the receipt cost plus the frozen penalty cap in exactly one Escrow debit", {
		timeout: 180_000,
	}, async () => {
		const timing = createTimingLog("revert penalty");
		const subSolver = FIXTURE.subSolver.address;
		const startBlock = await publicClient.getBlockNumber();
		const balanceBefore = await effectiveBalance(subSolver);

		const orderUid = await placeSellOrder(
			FIXTURE.trader,
			CONTRACTS.usdc,
			CONTRACTS.weth,
			SELL_AMOUNT,
		);
		orders.push(orderUid);
		const buyAmount = await quote(CONTRACTS.usdc, CONTRACTS.weth, SELL_AMOUNT);
		let id: number | undefined;
		const { settlement } = await revertNextSettlement({
			orderUid,
			submit: async () => {
				const result = await submitProposalInAuction(
					exactProposal(
						FIXTURE.subSolver,
						orderUid,
						CONTRACTS.usdc,
						CONTRACTS.weth,
						SELL_AMOUNT,
						buyAmount,
						1_000_000n,
					),
					timing,
				);
				if (!result.response.ok) throw new Error(await result.response.text());
				proposals.push(result.id);
				id = result.id;
			},
			before: async () => [await sendWethBuy(WETH_BUY)],
		});
		if (id === undefined) throw new Error("Expected a proposal to be admitted");
		expect(settlement.status).toBe("reverted");
		timing(`settlement ${settlement.transactionHash} reverted on-chain`);

		const reverted = await waitForProposalStatus(
			subSolverWallet,
			id,
			["settleFailed", "penalized"],
			60_000,
		);
		expect(reverted.rejectionReason).toBe("SettlementReverted");
		expect(String(reverted.settlementTxHash).toLowerCase()).toBe(
			settlement.transactionHash.toLowerCase(),
		);

		const [debit] = await waitForDebits(subSolver, startBlock, 1, 90_000);
		if (!debit) throw new Error("unreachable");
		timing(`Escrow debit ${debit.transactionHash}`);
		const cap = await settlementPenaltyCap(id);
		const receiptCost = settlement.gasUsed * settlement.effectiveGasPrice;
		expect(debit.amount).toBe(receiptCost + cap);
		expect(debit.shortfall).toBe(0n);

		const debitTx = await publicClient.getTransaction({ hash: debit.transactionHash });
		const debitReceipt = await publicClient.getTransactionReceipt({
			hash: debit.transactionHash,
		});
		expect(debitTx.from.toLowerCase()).toBe(ACCOUNTS.escrowOperator.address.toLowerCase());
		expect(debitTx.to?.toLowerCase()).toBe(CONTRACTS.escrow.toLowerCase());
		expect(debitReceipt.status).toBe("success");
		expect(debitTx.gas).toBeGreaterThanOrEqual(OPERATOR_GAS_FLOOR);

		// Several penalty ticks later the same revert has still been charged once.
		await new Promise((resolve) => setTimeout(resolve, 3 * PENALTY_TICK_MS + 1_000));
		expect(await debitsSince(subSolver, startBlock)).toHaveLength(1);
		expect(await effectiveBalance(subSolver)).toBe(balanceBefore - debit.amount);

		const operation = await debitOperationByHash(debit.transactionHash);
		expect(operation).toMatchObject({
			status: "completed",
			amount: debit.amount.toString(),
			collectedAmount: debit.amount.toString(),
			shortfall: "0",
		});
		const entries = await penaltyEntries(id);
		expect(entries).toEqual([{ closed: true, collectionOperationId: operation?.id }]);
		timing("debit bookkeeping verified");
	});
});
