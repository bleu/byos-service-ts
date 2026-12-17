/** Orders, proposals and market moves shared by the escrow financial tests. */
import {
	type Address,
	encodeFunctionData,
	erc20Abi,
	type Hash,
	maxUint256,
	pad,
	parseAbi,
	type WalletClient,
} from "viem";
import { getProposal, type SubmitProposalParams } from "./byos.js";
import { deployerWallet, publicClient } from "./clients.js";
import { CONTRACTS } from "./config.js";
import { type E2eFixture, FINANCIAL_IDENTITIES, fixtureWallet } from "./fixtures.js";
import { buildSellInteractions } from "./interactions.js";
import { FRONT_RUN_FEES } from "./mining.js";
import { fundToken, getAmountsOut, signAndSubmitOrder } from "./orderbook.js";

type Identity = { key: `0x${string}`; address: Address };

const ROUTER = parseAbi([
	"function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])",
]);

/** Place a sell order with a loose limit; BYOS routes must still beat it. */
export async function placeSellOrder(
	trader: Identity,
	sellToken: Address,
	buyToken: Address,
	sellAmount: bigint,
): Promise<string> {
	return signAndSubmitOrder(fixtureWallet(trader), {
		sellToken,
		buyToken,
		receiver: trader.address,
		sellAmount,
		buyAmount: 1n,
		validTo: Math.floor(Date.now() / 1000) + 600,
		appData: pad("0x00", { size: 32 }),
		feeAmount: 0n,
		kind: "sell",
		partiallyFillable: false,
		sellTokenBalance: "erc20",
		buyTokenBalance: "erc20",
	});
}

/** The Uniswap V2 output for a direct swap at the current pool state. */
export async function quote(sellToken: Address, buyToken: Address, sellAmount: bigint) {
	const [, out] = await getAmountsOut(publicClient, sellAmount, [sellToken, buyToken]);
	if (out === undefined) throw new Error("missing router quote");
	return out;
}

/**
 * A v1 proposal: zero slippage, so the signed minimum, the signed quote and
 * the route's own output floor are all the same amount.
 */
export function exactProposal(
	subSolver: Identity,
	orderUid: string,
	sellToken: Address,
	buyToken: Address,
	sellAmount: bigint,
	buyAmount: bigint,
	gasLimit: bigint,
): Omit<SubmitProposalParams, "nonce"> {
	return {
		walletClient: fixtureWallet(subSolver),
		orderUid,
		sellToken,
		buyToken,
		sellAmount,
		minBuyAmount: buyAmount,
		quoteBuyAmount: buyAmount,
		gasLimit,
		interactions: buildSellInteractions(sellToken, buyToken, sellAmount, buyAmount),
	};
}

/** Statuses at or after the moment BYOS sent the proposal as its bid. */
const BID_OR_LATER = ["submitted", "settled", "settleFailed", "penalized", "lost"];

/** Poll quickly until BYOS bids the proposal; fail if it is rejected first. */
export async function waitForBid(
	wallet: WalletClient,
	proposalId: number,
	maxWaitMs = 60_000,
): Promise<{ status: string; [key: string]: unknown }> {
	const deadline = Date.now() + maxWaitMs;
	let last = "unobserved";
	while (Date.now() < deadline) {
		const proposal = await getProposal(wallet, proposalId);
		last = `${proposal.status} (${String(proposal.rejectionReason ?? "")})`;
		if (BID_OR_LATER.includes(proposal.status)) return proposal;
		if (proposal.status !== "candidate")
			throw new Error(`Proposal ${proposalId} left candidacy without a bid: ${last}`);
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
	throw new Error(`Proposal ${proposalId} was not bid within ${maxWaitMs}ms; last ${last}`);
}

/** Large orders consume the seeded balance, so financial tests top it up themselves. */
export async function topUpToken(owner: Address, token: Address, amount: bigint): Promise<void> {
	const balance = await publicClient.readContract({
		address: token,
		abi: erc20Abi,
		functionName: "balanceOf",
		args: [owner],
	});
	if (balance < amount)
		await fundToken(deployerWallet, publicClient, token, owner, amount - balance);
}

/**
 * Refill a fixture trader to its seeded balances. The financial tests sell most
 * of them, and the prerequisite check would otherwise fail the next run.
 */
export async function restoreFixtureTokens(fixture: E2eFixture): Promise<void> {
	await topUpToken(fixture.trader.address, CONTRACTS.usdc, fixture.seedUsdc);
	await topUpToken(fixture.trader.address, CONTRACTS.weth, fixture.seedWeth);
}

/** Give the market mover USDC, gas money and a router allowance. Idempotent. */
export async function prepareMarketMover(usdc: bigint): Promise<void> {
	const mover = FINANCIAL_IDENTITIES.marketMover;
	await publicClient.request({
		method: "anvil_setBalance" as "eth_chainId",
		params: [mover.address, "0x8ac7230489e80000"] as never,
	});
	const balance = await publicClient.readContract({
		address: CONTRACTS.usdc,
		abi: erc20Abi,
		functionName: "balanceOf",
		args: [mover.address],
	});
	if (balance < usdc)
		await fundToken(deployerWallet, publicClient, CONTRACTS.usdc, mover.address, usdc - balance);
	const wallet = fixtureWallet(mover);
	const allowance = await publicClient.readContract({
		address: CONTRACTS.usdc,
		abi: erc20Abi,
		functionName: "allowance",
		args: [mover.address, CONTRACTS.uniswapV2Router],
	});
	if (allowance < usdc) {
		const hash = await wallet.writeContract({
			address: CONTRACTS.usdc,
			abi: erc20Abi,
			functionName: "approve",
			args: [CONTRACTS.uniswapV2Router, maxUint256],
		});
		await publicClient.waitForTransactionReceipt({ hash });
	}
}

/**
 * Buy WETH with USDC ahead of a pending settlement. A v1 route signs its exact
 * quote as the output floor, so any such move makes the route revert.
 */
export function sendWethBuy(usdc: bigint): Promise<Hash> {
	const wallet = fixtureWallet(FINANCIAL_IDENTITIES.marketMover);
	return wallet.sendTransaction({
		to: CONTRACTS.uniswapV2Router,
		data: encodeFunctionData({
			abi: ROUTER,
			functionName: "swapExactTokensForTokens",
			args: [
				usdc,
				1n,
				[CONTRACTS.usdc, CONTRACTS.weth],
				wallet.account.address,
				BigInt(Math.floor(Date.now() / 1000) + 3600),
			],
		}),
		gas: 300_000n,
		...FRONT_RUN_FEES,
	});
}
