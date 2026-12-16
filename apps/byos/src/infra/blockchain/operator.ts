import {
	EscrowAbi,
	LegacyTrampolineExecutedAbi,
	TrampolineAbi,
	TrampolineFactoryAbi,
} from "@byos/common";
import type { Address, Hex, PublicClient, TransactionReceipt, WalletClient } from "viem";
import { decodeEventLog, encodeFunctionData, keccak256 } from "viem";
import type { DebitOutcome, ExecutedExpectation } from "../../domain/penalty.js";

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

	async effectiveBalance(subSolver: Address): Promise<bigint> {
		return this.publicClient.readContract({
			address: this.escrowAddress,
			abi: EscrowAbi,
			functionName: "effectiveBalance",
			args: [subSolver],
		});
	}

	async nonceContext(): Promise<{ key: string; pendingNonce: number }> {
		const account = this.walletClient.account;
		if (!account) throw new Error("escrow operator account missing");
		const chainId = await this.publicClient.getChainId();
		const pendingNonce = await this.publicClient.getTransactionCount({
			address: account.address,
			blockTag: "pending",
		});
		return { key: `${chainId}:${account.address.toLowerCase()}`, pendingNonce };
	}

	async prepareDebit(subSolver: Address, amount: bigint, reason: Hex) {
		const { request, account } = await this.prepareCall(
			this.debitCalldata(subSolver, amount, reason),
		);
		return async (nonce: number) => {
			const rawTransaction = await account.signTransaction({ ...request, nonce });
			return { rawTransaction, hash: keccak256(rawTransaction) };
		};
	}

	/** Produces stable bytes which callers must persist before broadcasting. */

	async signDebit(
		subSolver: Address,
		amount: bigint,
		reason: Hex,
		nonce?: number,
	): Promise<{ rawTransaction: Hex; hash: Hex }> {
		return this.signCall(this.debitCalldata(subSolver, amount, reason), nonce);
	}

	private debitCalldata(subSolver: Address, amount: bigint, reason: Hex) {
		return encodeFunctionData({
			abi: EscrowAbi,
			functionName: "debit",
			args: [subSolver, amount, reason],
		});
	}

	async signPause(nonce?: number): Promise<{ rawTransaction: Hex; hash: Hex }> {
		return this.signCall(encodeFunctionData({ abi: EscrowAbi, functionName: "pause" }), nonce);
	}
	async paused(): Promise<boolean> {
		return this.publicClient.readContract({
			address: this.escrowAddress,
			abi: EscrowAbi,
			functionName: "paused",
		});
	}
	async transactionOutcome(hash: Hex): Promise<"succeeded" | "reverted" | null> {
		try {
			const receipt = await this.publicClient.getTransactionReceipt({ hash });
			return receipt.status === "success" ? "succeeded" : "reverted";
		} catch {
			return null;
		}
	}
	async transactionEvidence(hash: Hex) {
		const receipt = await this.publicClient.getTransactionReceipt({ hash });
		const transaction = await this.publicClient.getTransaction({ hash });
		const block = await this.publicClient.getBlock({ blockHash: receipt.blockHash });
		return {
			transactionHash: hash,
			blockNumber: receipt.blockNumber.toString(),
			blockTimestamp: block.timestamp.toString(),
			calldata: transaction.input,
			from: receipt.from,
			to: receipt.to,
		};
	}
	private async signCall(data: Hex, nonce?: number): Promise<{ rawTransaction: Hex; hash: Hex }> {
		const { request, account } = await this.prepareCall(data, nonce);
		const rawTransaction = await account.signTransaction(request);
		return { rawTransaction, hash: keccak256(rawTransaction) };
	}

	private async prepareCall(data: Hex, nonce?: number) {
		const account = this.walletClient.account;
		if (!account?.signTransaction) throw new Error("escrow operator cannot sign transactions");
		const request = await this.walletClient.prepareTransactionRequest({
			account,
			chain: this.walletClient.chain,
			to: this.escrowAddress,
			data,
			...(nonce === undefined ? {} : { nonce }),
		});
		// The accumulator can be swept between estimation and inclusion. Empty-to-
		// nonempty storage writes and a newly funded balance need extra execution gas.
		// This is a transaction limit, not an extra charge: only used gas is paid.
		if (request.gas === undefined) throw new Error("Escrow operator gas estimate missing");
		const paddedGas = request.gas + 50_000n;
		request.gas = paddedGas < 150_000n ? 150_000n : paddedGas;
		const { account: _requestAccount, chain: _requestChain, ...transaction } = request;
		return { account, request: transaction as Parameters<typeof account.signTransaction>[0] };
	}

	async broadcastSignedDebit(rawTransaction: Hex): Promise<Hex> {
		return this.publicClient.sendRawTransaction({ serializedTransaction: rawTransaction });
	}

	async debitOutcome(
		hash: Hex,
		expected: { subSolver: Address; reason: Hex },
	): Promise<DebitOutcome> {
		let receipt: TransactionReceipt;
		try {
			receipt = await this.publicClient.getTransactionReceipt({ hash });
		} catch {
			return null;
		}
		if (receipt.status !== "success") return "reverted";
		const events = [];
		for (const log of receipt.logs) {
			if (log.address.toLowerCase() !== this.escrowAddress.toLowerCase()) continue;
			try {
				events.push(
					decodeEventLog({
						abi: EscrowAbi,
						eventName: "Debited",
						data: log.data,
						topics: log.topics,
					}).args,
				);
			} catch {
				// Ignore other Escrow events, such as the ERC20 burn's Transfer.
			}
		}
		const [event] = events;
		if (!event || events.length !== 1) {
			throw new Error(
				`Expected one Debited from escrow ${this.escrowAddress} in tx ${hash}, found ${events.length}`,
			);
		}
		if (
			event._subSolver.toLowerCase() !== expected.subSolver.toLowerCase() ||
			event._reason.toLowerCase() !== expected.reason.toLowerCase()
		) {
			throw new Error(`Debited in tx ${hash} does not match the debit operation`);
		}
		return { status: "succeeded", collectedAmount: event._amount, shortfall: event._shortfall };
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
				const event = decodeEventLog({
					abi: expected.gasLimit === null ? LegacyTrampolineExecutedAbi : TrampolineAbi,
					data: log.data,
					topics: log.topics,
				});
				if (event.eventName === "Executed") events.push(event.args);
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
			event._ceiling !== expected.quoteBuyAmount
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
