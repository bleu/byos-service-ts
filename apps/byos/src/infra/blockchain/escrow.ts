import { setTimeout as delay } from "node:timers/promises";
import { EscrowAbi } from "@byos/common";
import type { Logger } from "pino";
import type { Address, PublicClient } from "viem";
import type { Proposal } from "../../domain/proposal.js";
import type { ValidateProposal, Verdict } from "../../domain/validator.js";
import { logValidationUnavailable } from "../validation-log.js";

export class EscrowValidator implements ValidateProposal {
	private cache = new Map<string, bigint | Promise<bigint>>();
	private readonly readBalance: (subSolver: Address) => Promise<bigint>;
	private readonly readBalanceBatch: (addresses: Address[]) => Promise<(bigint | null)[]>;

	constructor(
		publicClient: PublicClient,
		escrowAddress: Address,
		private readonly minCollateral: bigint,
		private readonly logger?: Logger,
		private readonly readEpoch?: (subSolver: Address) => Promise<string>,
	) {
		this.readBalance = createBatchedEscrowBalanceReader(publicClient, escrowAddress);
		this.readBalanceBatch = createEscrowBalanceReader(publicClient, escrowAddress);
	}

	/** Clear the balance cache at the start of each auction window. */
	beginAuction(): void {
		this.cache = new Map();
	}

	/**
	 * Prefetch balances for all known sub-solvers in one multicall.
	 * Called at /solve arrival to warm the cache before the competition window.
	 * New sub-solvers not in this set fall through to a fresh single call.
	 */
	async prefetchBalances(addresses: Address[]): Promise<void> {
		if (addresses.length === 0) return;
		try {
			const cache = this.cache;
			const keys = await Promise.all(
				addresses.map(
					async (address) => `${address.toLowerCase()}:${(await this.readEpoch?.(address)) ?? "0"}`,
				),
			);
			const balances = await this.readBalanceBatch(addresses);
			for (const [i, key] of keys.entries()) {
				const balance = balances[i];
				if (balance != null && !cache.has(key)) cache.set(key, balance);
			}
		} catch {
			// Best-effort: a failed prefetch just means cache misses on first proposal
		}
	}

	cachedBalance(address: Address, revision: string): bigint | null {
		const balance = this.cache.get(`${address.toLowerCase()}:${revision}`);
		return typeof balance === "bigint" ? balance : null;
	}

	/** One authoritative read per address per auction, including concurrent callers. */
	async getBalance(subSolver: Address): Promise<bigint> {
		const cache = this.cache;
		const key = `${subSolver.toLowerCase()}:${(await this.readEpoch?.(subSolver)) ?? "0"}`;
		const cached = cache.get(key);
		if (cached !== undefined) return cached;

		const balance = this.readBalance(subSolver)
			.then((value) => {
				if (cache.get(key) === balance) cache.set(key, value);
				return value;
			})
			.catch((error: unknown) => {
				if (cache.get(key) === balance) cache.delete(key);
				throw error;
			});

		cache.set(key, balance);
		return balance;
	}

	async validate(proposal: Proposal): Promise<Verdict | null> {
		try {
			const balance = await this.getBalance(proposal.subSolver);

			// Gate 1: the sub-solver must hold at least MIN_COLLATERAL.
			if (balance < this.minCollateral) {
				return { kind: "reject", reason: "InsufficientEscrow", simulationRan: false };
			}

			return { kind: "accept", simulation: null };
		} catch (err) {
			logValidationUnavailable(this.logger, proposal, "escrow-balance", err);
			// All RPC errors → defer
			return null;
		}
	}
}

/**
 * Batched `effectiveBalance` read for the request-path balance cache.
 *
 * A per-address failure comes back as `null`, not `0n`: the refresh job
 * files what it is told, and a zero would demote a funded sub-solver to the
 * negative set on nothing worse than a dropped RPC call.
 */
export function createEscrowBalanceReader(
	publicClient: PublicClient,
	escrowAddress: Address,
): (addresses: Address[]) => Promise<(bigint | null)[]> {
	return async (addresses) => {
		const results = await publicClient.multicall({
			contracts: addresses.map((address) => ({
				address: escrowAddress,
				abi: EscrowAbi,
				functionName: "effectiveBalance" as const,
				args: [address] as const,
			})),
			// One request per call to this function, so BALANCE_REFRESH_BATCH_SIZE
			// is the real batch. viem otherwise re-chunks by encoded calldata
			// size (1024 bytes by default), which quietly splits a 50-address
			// batch into two round trips.
			batchSize: 0,
		});

		return results.map((r) => (r.status === "success" ? (r.result as bigint) : null));
	};
}

/**
 * Collect independent validation reads into bounded, explicit multicalls.
 * This one-shot RPC collection window is not a background job scheduler.
 * Per-tick caching and address deduplication belong to EscrowValidator.
 */
export function createBatchedEscrowBalanceReader(
	publicClient: PublicClient,
	escrowAddress: Address,
	{ waitMs = 100, batchSize = 50 }: { waitMs?: number; batchSize?: number } = {},
): (address: Address) => Promise<bigint> {
	const readBatch = createEscrowBalanceReader(publicClient, escrowAddress);
	let pending: {
		address: Address;
		resolve: (balance: bigint) => void;
		reject: (error: unknown) => void;
	}[] = [];
	let scheduled = false;

	const flush = async () => {
		const requests = pending;
		pending = [];
		scheduled = false;
		for (let offset = 0; offset < requests.length; offset += batchSize) {
			const batch = requests.slice(offset, offset + batchSize);
			try {
				const balances = await readBatch(batch.map((request) => request.address));
				for (const [index, request] of batch.entries()) {
					const balance = balances[index];
					if (balance == null) request.reject(new Error("Escrow balance unavailable"));
					else request.resolve(balance);
				}
			} catch (error) {
				for (const request of batch) request.reject(error);
			}
		}
	};

	return (address) =>
		new Promise<bigint>((resolve, reject) => {
			pending.push({ address, resolve, reject });
			if (!scheduled) {
				scheduled = true;
				void delay(waitMs).then(flush);
			}
		});
}
