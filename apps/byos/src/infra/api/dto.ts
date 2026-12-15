import {
	type ContractInteraction,
	type CreateProposalRequest,
	computeInteractionsHash,
} from "@byos/common";
import type { Address, Hex } from "viem";
import { keccak256 } from "viem";
import type { Proposal } from "../../domain/proposal.js";

/** Parsed proposal fields ready for domain use. */
export interface ParsedProposal {
	orderUid: string;
	orderUidHash: Hex;
	sellToken: Address;
	buyToken: Address;
	sellAmount: bigint;
	minBuyAmount: bigint;
	quoteBuyAmount: bigint;
	gasLimit: bigint;
	interactions: ContractInteraction[];
	interactionsHash: Hex;
	validUntil: bigint;
	nonce: bigint;
	signature: Hex;
	/** Present when the sub-solver is an EIP-1271 contract signer. See ADR-0020. */
	subSolverAddress?: Address;
}

/** Parses a CreateProposalRequest into domain-ready fields. */
export function parseCreateProposalRequest(body: CreateProposalRequest): ParsedProposal {
	const orderUid = body.orderUid.toLowerCase();
	const orderUidHex = (orderUid.startsWith("0x") ? orderUid : `0x${orderUid}`) as Hex;
	const orderUidHash = keccak256(orderUidHex);

	// The wire grammar allows bare hex (no 0x); viem requires the prefix.
	const hex = (s: string): Hex => (s.startsWith("0x") ? s : `0x${s}`) as Hex;

	const interactions: ContractInteraction[] = body.interactions.map((i) => ({
		target: i.target as Address,
		value: BigInt(i.value),
		callData: hex(i.callData),
	}));

	const interactionsHash = computeInteractionsHash(interactions);

	return {
		orderUid: orderUidHex,
		orderUidHash,
		sellToken: body.sellToken.toLowerCase() as Address,
		buyToken: body.buyToken.toLowerCase() as Address,
		sellAmount: BigInt(body.sellAmount),
		minBuyAmount: BigInt(body.minBuyAmount),
		quoteBuyAmount: BigInt(body.quoteBuyAmount),
		gasLimit: BigInt(body.gasLimit),
		interactions,
		interactionsHash,
		validUntil: BigInt(body.validUntil),
		nonce: BigInt(body.nonce),
		signature: hex(body.signature),
		...(body.subSolverAddress !== undefined
			? { subSolverAddress: body.subSolverAddress.toLowerCase() as Address }
			: {}),
	};
}

/** Converts a domain Proposal to the GET /proposal/:id response body. */
export function proposalToGetResponse(p: Proposal) {
	return {
		id: p.id,
		subSolver: p.subSolver,
		orderUid: p.orderUid,
		sellToken: p.sellToken,
		buyToken: p.buyToken,
		sellAmount: p.sellAmount.toString(),
		minBuyAmount: p.minBuyAmount.toString(),
		quoteBuyAmount: p.quoteBuyAmount.toString(),
		gasLimit: p.gasLimit?.toString() ?? null,
		interactions: p.interactions.map((i) => ({
			target: i.target,
			value: i.value.toString(),
			callData: i.callData,
		})),
		validUntil: p.validUntil.toString(),
		nonce: p.nonce.toString(),
		signature: p.signature,
		status: p.status,
		createdAt: p.createdAt.toISOString(),
		statusChangedAt: p.statusChangedAt.toISOString(),
		...(p.rejectionReason ? { rejectionReason: p.rejectionReason } : {}),
		...(p.gasUsed != null ? { gasUsed: p.gasUsed.toString() } : {}),
		estimatedGas: p.estimatedGas?.toString() ?? null,
		...(p.trampoline ? { trampoline: p.trampoline } : {}),
		...(p.settlementTxHash ? { settlementTxHash: p.settlementTxHash } : {}),
		...(p.penaltyTxHash ? { penaltyTxHash: p.penaltyTxHash } : {}),
		...(p.simulationFailureParams != null
			? { simulationFailureParams: p.simulationFailureParams }
			: {}),
		...(p.sellTokenRefPrice !== null ? { sellTokenRefPrice: p.sellTokenRefPrice } : {}),
		...(p.surplusTokenRefPrice !== null ? { surplusTokenRefPrice: p.surplusTokenRefPrice } : {}),
		...(p.auctionGasPrice !== null ? { auctionGasPrice: p.auctionGasPrice } : {}),
		...(p.clearingPrices !== null ? { clearingPrices: p.clearingPrices } : {}),
		...(p.simulationBuyAmount !== null
			? { simulationBuyAmount: p.simulationBuyAmount.toString() }
			: {}),
	};
}

/** Converts a domain Proposal to metadata for list responses. */
export function proposalToMetadata(p: Proposal) {
	return {
		id: p.id,
		subSolver: p.subSolver,
		orderUid: p.orderUid,
		sellToken: p.sellToken,
		buyToken: p.buyToken,
		sellAmount: p.sellAmount.toString(),
		minBuyAmount: p.minBuyAmount.toString(),
		quoteBuyAmount: p.quoteBuyAmount.toString(),
		gasLimit: p.gasLimit?.toString() ?? null,
		validUntil: p.validUntil.toString(),
		status: p.status,
		createdAt: p.createdAt.toISOString(),
		statusChangedAt: p.statusChangedAt.toISOString(),
		...(p.rejectionReason ? { rejectionReason: p.rejectionReason } : {}),
		...(p.gasUsed != null ? { gasUsed: p.gasUsed.toString() } : {}),
		estimatedGas: p.estimatedGas?.toString() ?? null,
		...(p.trampoline ? { trampoline: p.trampoline } : {}),
		...(p.settlementTxHash ? { settlementTxHash: p.settlementTxHash } : {}),
		...(p.penaltyTxHash ? { penaltyTxHash: p.penaltyTxHash } : {}),
	};
}

/** Converts a list of Proposals to the list response body. */
export function proposalToListResponse(proposals: Proposal[]) {
	return {
		proposals: proposals.map(proposalToMetadata),
	};
}
