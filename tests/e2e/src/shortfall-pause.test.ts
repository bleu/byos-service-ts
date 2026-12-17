/**
 * A sub-solver that moves its collateral out before a penalty is collected:
 * BYOS collects what is left, records the rest as a loss, and pauses the Escrow.
 *
 * The transfer is requested in the block where the settlement reverts and
 * executed in the next block, before the operator's debit lands. Requesting it
 * earlier would zero the sub-solver's effective balance and stop BYOS bidding.
 *
 * The Escrow is global state: afterAll unpauses it and restores the cooldown,
 * whether or not the test passed.
 */
import { BaseError, ContractFunctionRevertedError, type Hash } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	cancelProposals,
	submitProposalInAuction,
	submitProposalUntilTrade,
	waitForProposalStatus,
} from "./helpers/byos.js";
import { deployerWallet, publicClient } from "./helpers/clients.js";
import { ACCOUNTS, CONTRACTS } from "./helpers/config.js";
import {
	closeDb,
	debitOperationByHash,
	escrowIncidents,
	settlementPenaltyCap,
} from "./helpers/db.js";
import {
	debitsSince,
	ESCROW_ACTIONS,
	effectiveBalance,
	escrowCall,
	escrowPaused,
	OPERATOR_ROLE,
	pausesSince,
	pendingTransferId,
	rawBalance,
	sendTransferCall,
	transferCooldownPeriod,
	transferRequestId,
	waitForDebits,
} from "./helpers/escrow.js";
import {
	exactProposal,
	placeSellOrder,
	prepareMarketMover,
	quote,
	restoreFixtureTokens,
	sendWethBuy,
} from "./helpers/financial.js";
import { E2E_FIXTURES, FINANCIAL_IDENTITIES, fixtureWallet } from "./helpers/fixtures.js";
import { revertNextSettlement } from "./helpers/mining.js";
import { cancelOrders, depositToEscrow } from "./helpers/orderbook.js";
import { assertE2ePrerequisites } from "./helpers/prerequisites.js";
import { createTimingLog } from "./helpers/timing.js";

const FIXTURE = E2E_FIXTURES.financialShortfall;
const BYSTANDER = E2E_FIXTURES.financialBystander;
const SELL_AMOUNT = 30_000_000_000n;
const BYSTANDER_SELL_AMOUNT = 1_000_000_000n;
const WETH_BUY = 20_000_000_000n;
/** Collateral left behind: well below the ~0.004 ETH penalty. */
const LEFTOVER = 10n ** 15n;
const PENALTY_TICK_MS = 2_000;

const subSolverWallet = fixtureWallet(FIXTURE.subSolver);
const adminWallet = fixtureWallet(ACCOUNTS.escrowAdmin);
const pauseOperatorWallet = fixtureWallet(FINANCIAL_IDENTITIES.pauseOperator);
const orders: string[] = [];
const bystanderOrders: string[] = [];
const proposals: number[] = [];
let originalCooldown: bigint | undefined;
let pauseRoleGranted = false;
/** Set once collateral has moved out: from then on BYOS will pause the Escrow. */
let pauseExpected = false;

async function setEthBalance(address: `0x${string}`) {
	await publicClient.request({
		method: "anvil_setBalance" as "eth_chainId",
		params: [address, "0x8ac7230489e80000"] as never,
	});
}

async function restoreEscrow() {
	if (await escrowPaused()) await escrowCall(pauseOperatorWallet, "unpause", []);
	const pending = await pendingTransferId(FIXTURE.subSolver.address);
	if (pending !== 0n) await escrowCall(subSolverWallet, "cancelTransfer", [pending]);
	const balance = await rawBalance(FIXTURE.subSolver.address);
	if (balance < FIXTURE.seedEscrow)
		await depositToEscrow(
			deployerWallet,
			publicClient,
			FIXTURE.subSolver.address,
			FIXTURE.seedEscrow - balance,
		);
}

beforeAll(async () => {
	await restoreFixtureTokens(FIXTURE);
	await restoreFixtureTokens(BYSTANDER);
	await setEthBalance(FIXTURE.subSolver.address);
	await setEthBalance(FINANCIAL_IDENTITIES.pauseOperator.address);
	// A dedicated operator unpauses, so the test never spends a nonce BYOS reserved.
	await escrowCall(adminWallet, "grantRole", [
		OPERATOR_ROLE,
		FINANCIAL_IDENTITIES.pauseOperator.address,
	]);
	pauseRoleGranted = true;
	await restoreEscrow();
	await assertE2ePrerequisites(FIXTURE);
	await assertE2ePrerequisites(BYSTANDER);
	originalCooldown = await transferCooldownPeriod();
	await escrowCall(adminWallet, "setTransferCooldownPeriod", [1n]);
	await prepareMarketMover(WETH_BUY);
}, 120_000);

async function restoreGlobalEscrow() {
	if (!pauseRoleGranted) return;
	// Let the worker finish a pause it may have started before the test failed.
	if (pauseExpected) {
		const deadline = Date.now() + 60_000;
		while (!(await escrowPaused()) && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 500));
	}
	try {
		await restoreEscrow();
		if (originalCooldown !== undefined)
			await escrowCall(adminWallet, "setTransferCooldownPeriod", [originalCooldown]);
	} finally {
		await escrowCall(adminWallet, "revokeRole", [
			OPERATOR_ROLE,
			FINANCIAL_IDENTITIES.pauseOperator.address,
		]);
	}
}

afterAll(async () => {
	const results = await Promise.allSettled([
		restoreGlobalEscrow(),
		cancelProposals(subSolverWallet, proposals),
		cancelOrders(fixtureWallet(FIXTURE.trader), orders),
		cancelOrders(fixtureWallet(BYSTANDER.trader), bystanderOrders),
		closeDb(),
	]);
	const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
	if (errors.length) throw new AggregateError(errors, "Shortfall test cleanup failed");
}, 120_000);

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string) {
	const deadline = Date.now() + 60_000;
	let value = await read();
	while (!done(value)) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 500));
		value = await read();
	}
	return value;
}

describe("collection shortfall", () => {
	it("records the loss, pauses the Escrow, keeps BYOS bidding and never charges the top-up", {
		timeout: 300_000,
	}, async () => {
		const timing = createTimingLog("shortfall pause");
		const subSolver = FIXTURE.subSolver.address;
		const startBlock = await publicClient.getBlockNumber();
		expect(await escrowPaused()).toBe(false);
		const incidentsBefore = (await escrowIncidents(subSolver)).length;

		const orderUid = await placeSellOrder(
			FIXTURE.trader,
			CONTRACTS.usdc,
			CONTRACTS.weth,
			SELL_AMOUNT,
		);
		orders.push(orderUid);
		const buyAmount = await quote(CONTRACTS.usdc, CONTRACTS.weth, SELL_AMOUNT);
		let id: number | undefined;
		const moved = (await rawBalance(subSolver)) - LEFTOVER;
		let request: Hash | undefined;
		const { settlement, after } = await revertNextSettlement({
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
			before: async () => {
				request = await sendTransferCall(subSolverWallet, {
					functionName: "requestTransfer",
					args: [FINANCIAL_IDENTITIES.transferRecipient.address, moved],
				});
				return [await sendWethBuy(WETH_BUY), request];
			},
			after: async () => {
				if (!request) throw new Error("transfer was not requested");
				const requestId = await transferRequestId(request);
				return [
					await sendTransferCall(subSolverWallet, {
						functionName: "executeTransfer",
						args: [subSolver, requestId],
					}),
				];
			},
		});
		pauseExpected = true;
		if (id === undefined) throw new Error("Expected a proposal to be admitted");
		expect(settlement.status).toBe("reverted");
		expect(after.map((receipt) => receipt.status)).toEqual(["success"]);
		timing("settlement reverted and collateral moved out");

		const reverted = await waitForProposalStatus(
			subSolverWallet,
			id,
			["settleFailed", "penalized"],
			60_000,
		);
		expect(reverted.rejectionReason).toBe("SettlementReverted");
		expect(reverted.settlementTxHash).toBe(settlement.transactionHash);

		// The partial collection completes the penalty; it is not retried.
		const [debit] = await waitForDebits(subSolver, startBlock, 1, 90_000);
		if (!debit) throw new Error("unreachable");
		const penalty =
			settlement.gasUsed * settlement.effectiveGasPrice + (await settlementPenaltyCap(id));
		expect(debit.amount).toBe(LEFTOVER);
		expect(debit.shortfall).toBe(penalty - LEFTOVER);
		const operation = await waitFor(
			() => debitOperationByHash(debit.transactionHash),
			(row) => row?.status === "completed",
			"the debit operation to complete",
		);
		expect(operation).toMatchObject({
			status: "completed",
			amount: penalty.toString(),
			collectedAmount: LEFTOVER.toString(),
			shortfall: (penalty - LEFTOVER).toString(),
		});
		timing(`partial collection ${debit.transactionHash}`);

		// A new shortfall pauses the Escrow globally, through the BYOS operator.
		await waitFor(escrowPaused, (paused) => paused, "the Escrow pause");
		const pauses = await pausesSince(startBlock);
		expect(pauses).toHaveLength(1);
		expect(pauses[0]?.account?.toLowerCase()).toBe(ACCOUNTS.escrowOperator.address.toLowerCase());
		const incidents = await waitFor(
			() => escrowIncidents(subSolver),
			(rows) => rows.slice(incidentsBefore).some((row) => row.status === "pause_confirmed"),
			"a confirmed pause incident",
		);
		const incident = incidents.slice(incidentsBefore);
		expect(incident).toHaveLength(1);
		expect(incident[0]).toMatchObject({
			kind: "collection_shortfall",
			operationId: operation?.id,
		});
		timing("Escrow paused for the shortfall");

		// Collateral cannot leave while paused.
		const blocked = await publicClient
			.simulateContract({
				account: FIXTURE.subSolver.address,
				address: CONTRACTS.escrow,
				abi: ESCROW_ACTIONS,
				functionName: "requestTransfer",
				args: [FINANCIAL_IDENTITIES.transferRecipient.address, LEFTOVER],
			})
			.then(
				() => null,
				(error: unknown) => error,
			);
		const revert =
			blocked instanceof BaseError
				? blocked.walk((e) => e instanceof ContractFunctionRevertedError)
				: null;
		expect(revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : blocked).toBe(
			"Escrow_EnforcedPause",
		);

		// The pause stops collateral movement, not BYOS: another order still settles.
		const bystanderOrder = await placeSellOrder(
			BYSTANDER.trader,
			CONTRACTS.usdc,
			CONTRACTS.weth,
			BYSTANDER_SELL_AMOUNT,
		);
		bystanderOrders.push(bystanderOrder);
		await submitProposalUntilTrade(
			exactProposal(
				BYSTANDER.subSolver,
				bystanderOrder,
				CONTRACTS.usdc,
				CONTRACTS.weth,
				BYSTANDER_SELL_AMOUNT,
				await quote(CONTRACTS.usdc, CONTRACTS.weth, BYSTANDER_SELL_AMOUNT),
				1_000_000n,
			),
			90_000,
			timing,
		);
		expect(await escrowPaused()).toBe(true);
		timing("bystander order settled while paused");

		// A top-up is not charged for the recorded loss, and does not unpause.
		await depositToEscrow(deployerWallet, publicClient, subSolver, 10n ** 18n);
		await new Promise((resolve) => setTimeout(resolve, 3 * PENALTY_TICK_MS + 1_000));
		expect(await debitsSince(subSolver, startBlock)).toHaveLength(1);
		expect(await effectiveBalance(subSolver)).toBe(LEFTOVER - debit.amount + 10n ** 18n);
		expect(await escrowPaused()).toBe(true);
		expect((await escrowIncidents(subSolver)).slice(incidentsBefore)).toHaveLength(1);
		timing("top-up left uncharged and the Escrow still paused");
	});
});
