import { type Address, encodeFunctionData, type Hex } from "viem";
import { Erc20Abi } from "./abis/erc20.js";
import { TrampolineAbi } from "./abis/trampoline.js";
import { TrampolineFactoryAbi } from "./abis/trampoline-factory.js";
import type { ContractInteraction, Proposal } from "./types.js";

export interface SettlementInteraction {
	target: Address;
	value: bigint;
	callData: Hex;
}

/** Deployment identity shared by simulation and the driver's settlement. */
export interface TrampolineInstance {
	address: Address;
	factory: Address;
	subSolver: Address;
}

/**
 * Encodes the three settlement intra-interactions that wrap a sub-solver's
 * proposal in a Trampoline `execute` call.
 *
 * 1. `factory.ensureDeployed(subSolver)` — restore deployment after a reorg
 * 2. `sellToken.transfer(trampoline, sellAmount)` — push trade capital
 * 3. `trampoline.execute(proposal, interactions, signature)` — run the route
 */
export function encodeTrampolineInteractions(
	trampoline: TrampolineInstance,
	proposal: Proposal,
	interactions: readonly ContractInteraction[],
	signature: Hex,
): [SettlementInteraction, SettlementInteraction, SettlementInteraction] {
	const ensureDeployed: SettlementInteraction = {
		target: trampoline.factory,
		value: 0n,
		callData: encodeFunctionData({
			abi: TrampolineFactoryAbi,
			functionName: "ensureDeployed",
			args: [trampoline.subSolver],
		}),
	};
	const transferCalldata = encodeFunctionData({
		abi: Erc20Abi,
		functionName: "transfer",
		args: [trampoline.address, proposal.sellAmount],
	});

	const transfer: SettlementInteraction = {
		target: proposal.sellToken,
		value: 0n,
		callData: transferCalldata,
	};

	const executeCalldata = encodeFunctionData({
		abi: TrampolineAbi,
		functionName: "execute",
		args: [
			{
				orderUidHash: proposal.orderUidHash,
				sellToken: proposal.sellToken,
				buyToken: proposal.buyToken,
				sellAmount: proposal.sellAmount,
				minBuyAmount: proposal.minBuyAmount,
				quoteBuyAmount: proposal.quoteBuyAmount,
				validUntil: proposal.validUntil,
				nonce: proposal.nonce,
			},
			interactions.map((i) => ({
				target: i.target,
				value: i.value,
				callData: i.callData,
			})),
			signature,
		],
	});

	const execute: SettlementInteraction = {
		target: trampoline.address,
		value: 0n,
		callData: executeCalldata,
	};

	return [ensureDeployed, transfer, execute];
}
