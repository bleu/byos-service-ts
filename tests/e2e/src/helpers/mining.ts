/**
 * Block production control for tests that need transaction ordering.
 *
 * The chain starts in mixed mining. Anvil cannot restore that mode over RPC,
 * so resumeMining() turns on instant mining and the block-ticker service in
 * docker-compose.e2e.yml adds the 2s empty blocks while automine is on.
 */
import { type Address, type Hash, parseGwei, type TransactionReceipt } from "viem";
import { mineBlock } from "./chain.js";
import { publicClient } from "./clients.js";
import { ACCOUNTS, CONFIG, CONTRACTS } from "./config.js";

/** Priority fee that places test transactions before the driver's settlement. */
export const FRONT_RUN_FEES = {
	maxPriorityFeePerGas: parseGwei("100"),
	maxFeePerGas: parseGwei("300"),
} as const;

function rpc(method: string, params: unknown[] = []) {
	return publicClient.request({ method: method as "eth_chainId", params: params as never });
}

/** Stop all block production, including instant mining of new transactions. */
async function pauseMining(): Promise<void> {
	await rpc("evm_setIntervalMining", [0]);
	await rpc("evm_setAutomine", [false]);
}

/** Resume instant mining; the block ticker resumes the 2s empty blocks. */
async function resumeMining(): Promise<void> {
	await rpc("evm_setAutomine", [true]);
}

async function withMiningPaused<T>(run: () => Promise<T>): Promise<T> {
	try {
		await pauseMining();
		return await run();
	} finally {
		await resumeMining();
	}
}

/** Produce a fresh real auction while mining is paused, then run its admissions. */
async function openAuction(orderUids: string[]): Promise<void> {
	async function readAuction() {
		const response = await fetch(`${CONFIG.orderbookUrl}/api/v1/auction`);
		if (!response.ok) throw new Error(`GET auction failed (${response.status})`);
		return (await response.json()) as { id: number; orders: { uid: string }[] };
	}

	const previous = await readAuction();
	const deadline = Date.now() + 30_000;
	let nextBlockAt = 0;
	while (Date.now() < deadline) {
		if (Date.now() >= nextBlockAt) {
			await mineBlock(publicClient);
			nextBlockAt = Date.now() + 2_000;
		}
		const auction = await readAuction();
		const present = new Set(auction.orders.map((order) => order.uid.toLowerCase()));
		if (auction.id !== previous.id && orderUids.every((uid) => present.has(uid.toLowerCase())))
			return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(
		`No fresh auction containing ${orderUids.join(", ")} after auction ${previous.id}`,
	);
}

export function inFreshAuction<T>(orderUids: string[], submit: () => Promise<T>): Promise<T> {
	return withMiningPaused(async () => {
		await openAuction(orderUids);
		return submit();
	});
}

interface PoolTransaction {
	hash: Hash;
	from: Address;
	to: Address | null;
}

/** Wait for a pending transaction from one address to another. */
async function waitForPendingTransaction(
	from: Address,
	to: Address,
	maxWaitMs: number,
): Promise<Hash> {
	const deadline = Date.now() + maxWaitMs;
	while (Date.now() < deadline) {
		const content = (await rpc("txpool_content")) as unknown as {
			pending: Record<string, Record<string, PoolTransaction>>;
		};
		for (const [sender, byNonce] of Object.entries(content.pending)) {
			if (sender.toLowerCase() !== from.toLowerCase()) continue;
			for (const tx of Object.values(byNonce))
				if (tx.to?.toLowerCase() === to.toLowerCase()) return tx.hash;
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`No pending transaction from ${from} to ${to} within ${maxWaitMs}ms`);
}

export interface ForcedRevert {
	settlement: TransactionReceipt;
	/** Receipts of the transactions mined in the block after the revert. */
	after: TransactionReceipt[];
}

/**
 * Turn the driver's next BYOS settlement into an on-chain revert.
 *
 * Admit the proposal after pausing mining so the driver's transaction stays
 * pending until the test is ready. Higher-priority `before` transactions land
 * ahead of it in the same block. The `after` transactions get priority in the
 * next block, timestamped two seconds later.
 */
export async function revertNextSettlement(steps: {
	orderUid: string;
	submit: () => Promise<void>;
	before: () => Promise<Hash[]>;
	after?: () => Promise<Hash[]>;
	maxWaitMs?: number;
}): Promise<ForcedRevert> {
	return withMiningPaused(async () => {
		await openAuction([steps.orderUid]);
		await steps.submit();
		const settlementHash = await waitForPendingTransaction(
			ACCOUNTS.byosSolver.address,
			CONTRACTS.gpv2Settlement,
			steps.maxWaitMs ?? 30_000,
		);
		const beforeHashes = await steps.before();
		await mineBlock(publicClient);
		const settlement = await publicClient.getTransactionReceipt({ hash: settlementHash });
		for (const hash of beforeHashes) {
			const receipt = await publicClient.getTransactionReceipt({ hash });
			if (receipt.status !== "success") throw new Error(`Front-running transaction ${hash} failed`);
			if (
				receipt.blockNumber !== settlement.blockNumber ||
				receipt.transactionIndex >= settlement.transactionIndex
			)
				throw new Error(`Front-running transaction ${hash} was not mined before the settlement`);
		}
		const after: TransactionReceipt[] = [];
		if (steps.after) {
			const afterHashes = await steps.after();
			// Blocks mined back to back can share a timestamp; step past it so
			// time-gated calls (such as a 1s transfer cooldown) can succeed.
			const { timestamp } = await publicClient.getBlock({ blockNumber: settlement.blockNumber });
			await rpc("evm_setNextBlockTimestamp", [Number(timestamp) + 2]);
			await mineBlock(publicClient);
			for (const hash of afterHashes)
				after.push(await publicClient.getTransactionReceipt({ hash }));
		}
		return { settlement, after };
	});
}
