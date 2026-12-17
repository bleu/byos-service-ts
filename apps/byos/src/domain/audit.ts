import type { Status } from "@byos/common";
import type { Address, Hex } from "viem";
import type { Proposal } from "./proposal.js";

export type AuditKind =
	| { type: "received"; proposal: Proposal }
	| {
			type: "nonceConflict";
			proposalId: number;
			subSolver: Address;
			orderUid: string;
			incomingFingerprint: string;
	  }
	| { type: "cancelled"; proposalId: number; subSolver: Address; orderUid: string }
	| {
			type: "statusChanged";
			proposalId: number;
			subSolver: Address;
			orderUid: string;
			from: Status;
			to: Status;
			rejectionReason: string | null;
			settlementTxHash: Hex | null;
	  }
	| {
			type: "penalized";
			proposalId: number;
			subSolver: Address;
			orderUid: string;
			amount: bigint;
			/** Absent on historical audit events and queued jobs. */
			requestedAmount?: bigint;
			shortfall?: bigint;
			settlementTxHash: Hex | null;
			penaltyTxHash: Hex;
	  }
	| {
			type: "nonSettlementDebited";
			proposalId: number;
			subSolver: Address;
			orderUid: string;
			amount: bigint;
			/** Absent on historical audit events and queued jobs. */
			requestedAmount?: bigint;
			shortfall?: bigint;
			penaltyTxHash: Hex;
	  }
	| {
			type: "bufferDebited";
			subSolver: Address;
			amount: bigint;
			/** Absent on historical audit events and queued jobs. */
			requestedAmount?: bigint;
			shortfall?: bigint;
			clearTxHash: Hex;
			entryCount: number;
	  }
	| {
			type: "driverNotified";
			proposalId: number;
			subSolver: Address;
			orderUid: string;
			notificationKind: string;
	  };

export interface AuditEvent {
	idempotencyKey?: string;
	occurredAt: Date;
	kind: AuditKind;
}

/** Maps an audit kind to a stable event type string for storage. */
export function eventType(kind: AuditKind): string {
	switch (kind.type) {
		case "received":
			return "received";
		case "nonceConflict":
			return "nonce_conflict";
		case "cancelled":
			return "cancelled";
		case "penalized":
			return "penalized";
		case "nonSettlementDebited":
			return "non_settlement_debited";
		case "bufferDebited":
			return "buffer_debited";
		case "driverNotified":
			return "driver_notified";
		case "statusChanged": {
			const { to } = kind;
			if (to === "rejected") return "rejected";
			if (to === "simFailed") return "sim_failed";
			if (to === "settled") return "settled";
			if (to === "settleFailed") return "settle_failed";
			if (to === "cancelled") return "cancelled";
			if (to === "submitted") return "resubmitted";
			if (to === "lost") return "lost";
			return "status_changed";
		}
	}
}

/** Builds the JSON payload for audit persistence. */
export function auditPayload(kind: AuditKind): Record<string, unknown> {
	switch (kind.type) {
		case "received":
			return {
				id: kind.proposal.id,
				subSolver: kind.proposal.subSolver,
				orderUid: kind.proposal.orderUid,
				orderUidHash: kind.proposal.orderUidHash,
				sellAmount: kind.proposal.sellAmount.toString(),
				minBuyAmount: kind.proposal.minBuyAmount.toString(),
				quoteBuyAmount: kind.proposal.quoteBuyAmount.toString(),
				gasLimit: kind.proposal.gasLimit?.toString() ?? null,
				interactions: kind.proposal.interactions.map((i) => ({
					target: i.target,
					value: i.value.toString(),
					callData: i.callData,
				})),
				interactionsHash: kind.proposal.interactionsHash,
				validUntil: kind.proposal.validUntil.toString(),
				nonce: kind.proposal.nonce.toString(),
				signature: kind.proposal.signature,
			};
		case "nonceConflict":
			return { incomingFingerprint: kind.incomingFingerprint };
		case "cancelled":
			return {};
		case "statusChanged":
			return {
				from: kind.from,
				to: kind.to,
				...(kind.rejectionReason ? { rejectionReason: kind.rejectionReason } : {}),
				...(kind.settlementTxHash ? { settlementTxHash: kind.settlementTxHash } : {}),
			};
		case "penalized":
			return {
				amount: kind.amount.toString(),
				...(kind.requestedAmount !== undefined
					? { requestedAmount: kind.requestedAmount.toString() }
					: {}),
				...(kind.shortfall !== undefined ? { shortfall: kind.shortfall.toString() } : {}),
				settlementTxHash: kind.settlementTxHash,
				penaltyTxHash: kind.penaltyTxHash,
			};
		case "nonSettlementDebited":
			return {
				amount: kind.amount.toString(),
				...(kind.requestedAmount !== undefined
					? { requestedAmount: kind.requestedAmount.toString() }
					: {}),
				...(kind.shortfall !== undefined ? { shortfall: kind.shortfall.toString() } : {}),
				penaltyTxHash: kind.penaltyTxHash,
			};
		case "bufferDebited":
			return {
				amount: kind.amount.toString(),
				...(kind.requestedAmount !== undefined
					? { requestedAmount: kind.requestedAmount.toString() }
					: {}),
				...(kind.shortfall !== undefined ? { shortfall: kind.shortfall.toString() } : {}),
				clearTxHash: kind.clearTxHash,
				entryCount: kind.entryCount,
			};
		case "driverNotified":
			return {
				kind: kind.notificationKind,
			};
	}
}
