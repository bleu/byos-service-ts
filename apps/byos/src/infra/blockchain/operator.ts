import {
	EscrowAbi,
	LegacyTrampolineExecutedAbi,
	TrampolineAbi,
	TrampolineFactoryAbi,
} from "@byos/common";
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { decodeEventLog, encodeFunctionData, keccak256 } from "viem";
import type { ExecutedExpectation } from "../../domain/penalty.js";

const CONFIRMATION_TIMEOUT = 120_000; // 120 seconds

export class EscrowOperator {
	private trampolineCache = new Map<string, Address>();

	constructor(
		private readonly walletClient: WalletClient,
		private readonly publicClient: PublicClient,
		private readonly escrowAddress: Address,
		private readonly trampolineFactory: Address,
	) {}

	/** Fetches the on-chain cost of a settlement transaction (gasUsed × effectiveGasPrice). */
	async settlementCost(txHash: Hex): Promise<bigint> {
		const receipt = await this.publicClient.getTransactionReceipt({ hash: txHash });
		return receipt.gasUsed * receipt.effectiveGasPrice;
	}

	/** Compatibility wrapper for callers not yet migrated to durable operations. */
	async debit(subSolver: Address, amount: bigint, reason: Hex): Promise<Hex> {
		const signed = await this.signDebit(subSolver, amount, reason);
		const hash = await this.broadcastSignedDebit(signed.rawTransaction);
		const receipt = await this.publicClient.waitForTransactionReceipt({
			hash,
			timeout: CONFIRMATION_TIMEOUT,
		});
		if (receipt.status === "reverted") throw new Error(`debit tx ${hash} reverted`);
		return hash;
	}

	/** Produces stable bytes which callers must persist before broadcasting. */
	async signDebit(
		subSolver: Address,
		amount: bigint,
		reason: Hex,
	): Promise<{ rawTransaction: Hex; hash: Hex }> {
		const account = this.walletClient.account;
		if (!account?.signTransaction) throw new Error("escrow operator cannot sign transactions");
		const data = encodeFunctionData({
			abi: EscrowAbi,
			functionName: "debit",
			args: [subSolver, amount, reason],
		});
		const request = await this.walletClient.prepareTransactionRequest({
			account,
			chain: this.walletClient.chain,
			to: this.escrowAddress,
			data,
		});
		const { account: _requestAccount, chain: _requestChain, ...transaction } = request;
		const rawTransaction = await account.signTransaction(
			transaction as Parameters<typeof account.signTransaction>[0],
		);
		return { rawTransaction, hash: keccak256(rawTransaction) };
	}

	async broadcastSignedDebit(rawTransaction: Hex): Promise<Hex> {
		return this.publicClient.sendRawTransaction({ serializedTransaction: rawTransaction });
	}

	async debitOutcome(hash: Hex): Promise<"succeeded" | "reverted" | null> {
		try {
			const receipt = await this.publicClient.getTransactionReceipt({ hash });
			return receipt.status === "success" ? "succeeded" : "reverted";
		} catch {
			return null;
		}
	}

	/**
	 * Reads the delivered delta from the sub-solver's own Trampoline in a settlement
	 * receipt. Any contract can emit an Executed-shaped log — the route's interactions
	 * and the order's pre-hooks run in the same tx — so only the instance at the
	 * factory's CREATE2 address is trusted, and it must carry the proposal's signed terms.
	 */
	async readExecutedDelta(txHash: Hex, expected: ExecutedExpectation): Promise<bigint> {
		const receipt = await this.publicClient.getTransactionReceipt({ hash: txHash });
		if (receipt.status !== "success") throw new Error(`Settlement tx ${txHash} did not succeed`);
		const trampoline = (
			expected.trampoline ?? (await this.resolveTrampoline(expected.subSolver))
		).toLowerCase();

		const events = [];
		for (const log of receipt.logs) {
			if (log.address.toLowerCase() !== trampoline) continue;
			try {
				events.push(
					decodeEventLog({
						abi: expected.gasLimit == null ? LegacyTrampolineExecutedAbi : TrampolineAbi,
						eventName: "Executed",
						data: log.data,
						topics: log.topics,
					}).args,
				);
			} catch {
				// Another Trampoline event, skip
			}
		}
		const [event] = events;
		if (!event || events.length !== 1) {
			throw new Error(
				`Expected one Executed from trampoline ${trampoline} in tx ${txHash}, found ${events.length}`,
			);
		}
		if (
			event._orderUidHash.toLowerCase() !== expected.orderUidHash.toLowerCase() ||
			event._floor !== expected.minBuyAmount ||
			event._ceiling !== expected.quoteBuyAmount ||
			(expected.gasLimit != null &&
				(!("_gasLimit" in event) ||
					event._gasLimit !== expected.gasLimit ||
					!("_gasUsed" in event) ||
					typeof event._gasUsed !== "bigint" ||
					event._gasUsed > expected.gasLimit))
		) {
			throw new Error(`Executed in tx ${txHash} does not match the proposal's signed terms`);
		}
		return event._delta;
	}

	private async resolveTrampoline(subSolver: Address): Promise<Address> {
		const key = subSolver.toLowerCase();
		const cached = this.trampolineCache.get(key);
		if (cached) return cached;

		const trampoline = await this.publicClient.readContract({
			address: this.trampolineFactory,
			abi: TrampolineFactoryAbi,
			functionName: "addressOf",
			args: [subSolver],
		});

		this.trampolineCache.set(key, trampoline);
		return trampoline;
	}
}
