/** Escrow reads and the admin, operator and sub-solver actions financial tests need. */
import { EscrowAbi } from "@byos/common";
import {
	type Address,
	type Hash,
	type Hex,
	keccak256,
	parseAbi,
	parseAbiItem,
	parseEventLogs,
	stringToHex,
	type WalletClient,
} from "viem";
import { publicClient } from "./clients.js";
import { CONTRACTS } from "./config.js";
import { FRONT_RUN_FEES } from "./mining.js";

export const ESCROW_ACTIONS = parseAbi([
	"function requestTransfer(address _recipient, uint256 _amount) returns (uint256)",
	"function executeTransfer(address _sender, uint256 _id)",
	"function cancelTransfer(uint256 _id)",
	"function transferRequest(address _sender) view returns ((uint256 id, address recipient, uint256 amount, uint256 requestedAt))",
	"function setTransferCooldownPeriod(uint256 _period)",
	"function transferCooldownPeriod() view returns (uint256)",
	"function grantRole(bytes32 role, address account)",
	"function revokeRole(bytes32 role, address account)",
	"function hasRole(bytes32 role, address account) view returns (bool)",
	"function pause()",
	"function unpause()",
	"function paused() view returns (bool)",
	"function balanceOf(address) view returns (uint256)",
	"event TransferRequested(address indexed _sender, address indexed _recipient, uint256 indexed _id, uint256 _amount)",
	"error Escrow_EnforcedPause()",
]);

const DEBITED = parseAbiItem(
	"event Debited(address indexed _subSolver, uint256 _amount, uint256 _shortfall, bytes32 _reason)",
);
const PAUSED = parseAbiItem("event Paused(address indexed _account)");

export const OPERATOR_ROLE = keccak256(stringToHex("OPERATOR_ROLE"));

export function effectiveBalance(subSolver: Address): Promise<bigint> {
	return publicClient.readContract({
		address: CONTRACTS.escrow,
		abi: EscrowAbi,
		functionName: "effectiveBalance",
		args: [subSolver],
	});
}

export function rawBalance(subSolver: Address): Promise<bigint> {
	return publicClient.readContract({
		address: CONTRACTS.escrow,
		abi: ESCROW_ACTIONS,
		functionName: "balanceOf",
		args: [subSolver],
	});
}

export function escrowPaused(): Promise<boolean> {
	return publicClient.readContract({
		address: CONTRACTS.escrow,
		abi: ESCROW_ACTIONS,
		functionName: "paused",
	});
}

export interface Debit {
	amount: bigint;
	shortfall: bigint;
	reason: Hex;
	transactionHash: Hash;
	blockNumber: bigint;
}

/** Escrow debits of one sub-solver since a block. */
export async function debitsSince(subSolver: Address, fromBlock: bigint): Promise<Debit[]> {
	const logs = await publicClient.getLogs({
		address: CONTRACTS.escrow,
		event: DEBITED,
		args: { _subSolver: subSolver },
		fromBlock,
		toBlock: "latest",
	});
	return logs.map((log) => ({
		amount: log.args._amount ?? 0n,
		shortfall: log.args._shortfall ?? 0n,
		reason: log.args._reason ?? "0x",
		transactionHash: log.transactionHash,
		blockNumber: log.blockNumber,
	}));
}

/** Poll until the sub-solver has at least `count` debits since `fromBlock`. */
export async function waitForDebits(
	subSolver: Address,
	fromBlock: bigint,
	count: number,
	maxWaitMs: number,
): Promise<Debit[]> {
	const deadline = Date.now() + maxWaitMs;
	while (Date.now() < deadline) {
		const debits = await debitsSince(subSolver, fromBlock);
		if (debits.length >= count) return debits;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new Error(`No Escrow debit for ${subSolver} within ${maxWaitMs}ms`);
}

/** Pause events since a block, with the account that paused. */
export async function pausesSince(fromBlock: bigint) {
	const logs = await publicClient.getLogs({
		address: CONTRACTS.escrow,
		event: PAUSED,
		fromBlock,
		toBlock: "latest",
	});
	return logs.map((log) => ({ account: log.args._account, transactionHash: log.transactionHash }));
}

/** Send an Escrow call and wait for it to succeed. */
export async function escrowCall(
	wallet: WalletClient,
	functionName:
		| "setTransferCooldownPeriod"
		| "grantRole"
		| "revokeRole"
		| "unpause"
		| "cancelTransfer",
	args: readonly unknown[],
): Promise<void> {
	if (!wallet.account) throw new Error("Escrow call requires an account");
	const hash = await wallet.writeContract({
		account: wallet.account,
		chain: wallet.chain,
		address: CONTRACTS.escrow,
		abi: ESCROW_ACTIONS,
		functionName,
		args: args as never,
	});
	const receipt = await publicClient.waitForTransactionReceipt({ hash });
	if (receipt.status !== "success") throw new Error(`Escrow ${functionName} reverted: ${hash}`);
}

/**
 * Sub-solver collateral transfer sent while mining is paused, with a priority
 * fee that orders it before the driver's or operator's transactions.
 */
export function sendTransferCall(
	wallet: WalletClient,
	call:
		| { functionName: "requestTransfer"; args: readonly [Address, bigint] }
		| { functionName: "executeTransfer"; args: readonly [Address, bigint] },
): Promise<Hash> {
	if (!wallet.account) throw new Error("Transfer call requires an account");
	return wallet.writeContract({
		account: wallet.account,
		chain: wallet.chain,
		address: CONTRACTS.escrow,
		abi: ESCROW_ACTIONS,
		functionName: call.functionName,
		args: call.args,
		// Fixed: estimation would run before the cooldown elapses, and an executed
		// transfer also deploys the recipient's Trampoline.
		gas: 3_000_000n,
		...FRONT_RUN_FEES,
	});
}

/** The id assigned by a mined requestTransfer. */
export async function transferRequestId(hash: Hash): Promise<bigint> {
	const receipt = await publicClient.getTransactionReceipt({ hash });
	const [event] = parseEventLogs({
		abi: ESCROW_ACTIONS,
		eventName: "TransferRequested",
		logs: receipt.logs,
	});
	if (!event) throw new Error(`requestTransfer ${hash} emitted no TransferRequested`);
	return event.args._id;
}

/** The sub-solver's pending collateral transfer request id, or 0n. */
export async function pendingTransferId(subSolver: Address): Promise<bigint> {
	const request = await publicClient.readContract({
		address: CONTRACTS.escrow,
		abi: ESCROW_ACTIONS,
		functionName: "transferRequest",
		args: [subSolver],
	});
	return request.id;
}

export function transferCooldownPeriod(): Promise<bigint> {
	return publicClient.readContract({
		address: CONTRACTS.escrow,
		abi: ESCROW_ACTIONS,
		functionName: "transferCooldownPeriod",
	});
}
