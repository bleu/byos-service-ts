/**
 * Block production control for tests that need transaction ordering.
 *
 * The chain starts in mixed mining. Anvil cannot restore that mode over RPC,
 * so resumeMining() turns on instant mining and the block-ticker service in
 * docker-compose.e2e.yml adds the 2s empty blocks while automine is on.
 */
import { type Address, type Hash, parseGwei, type TransactionReceipt } from "viem";
import { publicClient } from "./clients.js";
import { ACCOUNTS, CONTRACTS } from "./config.js";

/** Priority fee that places test transactions before the driver's settlement. */
export const FRONT_RUN_FEES = {
	maxPriorityFeePerGas: parseGwei("100"),
	maxFeePerGas: parseGwei("300"),
} as const;

function rpc(method: string, params: unknown[] = []) {
	return publicClient.request({ method: method as "eth_chainId", params: params as never });
}

/** Stop all block production, including instant mining of new transactions. */
export async function pauseMining(): Promise<void> {
	await rpc("evm_setIntervalMining", [0]);
	await rpc("evm_setAutomine", [false]);
}

/** Resume instant mining; the block ticker resumes the 2s empty blocks. */
export async function resumeMining(): Promise<void> {
	await rpc("evm_setAutomine", [true]);
}

export async function mine(): Promise<void> {
	await rpc("evm_mine");
}

interface PoolTransaction {
	hash: Hash;
	from: Address;
	to: Address | null;
}

/** Wait for a pending transaction from one address to another. */
export async function waitForPendingTransaction(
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
 * Call this once the winning bid is submitted, before the driver sends its
 * transaction. Mining stays paused until the settlement is in the pool. The
 * `before` transactions are sent with a higher priority fee so they are mined
 * first in the same block. The `after` transactions are mined alone in the
 * next block, two seconds later, before the penalty worker can broadcast
 * its debit.
 */
export async function revertNextSettlement(steps: {
	before: () => Promise<Hash[]>;
	after?: () => Promise<Hash[]>;
	maxWaitMs?: number;
}): Promise<ForcedRevert> {
	await pauseMining();
	try {
		const settlementHash = await waitForPendingTransaction(
			ACCOUNTS.byosSolver.address,
			CONTRACTS.gpv2Settlement,
			steps.maxWaitMs ?? 30_000,
		);
		const beforeHashes = await steps.before();
		await mine();
		const settlement = await publicClient.getTransactionReceipt({ hash: settlementHash });
		for (const hash of beforeHashes) {
			const receipt = await publicClient.getTransactionReceipt({ hash });
			if (receipt.status !== "success") throw new Error(`Front-running transaction ${hash} failed`);
			if (
				receipt.blockNumber !== settlement.blockNumber ||
				receipt.transactionIndex > settlement.transactionIndex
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
			await mine();
			for (const hash of afterHashes)
				after.push(await publicClient.getTransactionReceipt({ hash }));
		}
		return { settlement, after };
	} finally {
		await resumeMining();
	}
}
