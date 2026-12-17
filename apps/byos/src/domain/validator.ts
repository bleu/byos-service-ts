import type { RejectionReason } from "@byos/common";
import type { Address } from "viem";
import type { Proposal } from "./proposal.js";

/** Results of a successful settlement simulation. */
export interface SimulationOutcome {
	/** Replay context retained only if this candidate is sent to the driver. */
	simulationParams?: SimulationFailureParams;
	gasUsed: bigint;
	/** Settlement gas priced using the signed execute-body allowance, before the buffer. */
	estimatedGas: bigint;
	trampoline: Address;
	sellToken: Address;
	buyToken: Address;
	/** Buy token amount received by the trampoline (Executed._delta). */
	simulationBuyAmount: bigint;
	/** Native price of the sell token at validation time (1 token = N native wei / 1e18).
	 * Persisted so siblings can compute their cumulative exposure without re-fetching prices.
	 */
	sellTokenRefPrice: bigint;
}

/** Simulation replay context. The legacy name is kept for wire compatibility. */
export interface SimulationFailureParams {
	chainId: number;
	/** Block whose end state is loaded for replay. Trace records can be approximate. */
	blockNumber: string;
	timestamp: number;
	from: string;
	to: string;
	calldata: string;
	/** Overrides used by eth_simulateV1; absent on older diagnostic records. */
	stateOverrides?: Record<string, { code?: string; stateDiff?: Record<string, string> }>;
}

/** Outcome of validating a single proposal. */
export type Verdict =
	| { kind: "accept"; simulation: SimulationOutcome | null }
	| {
			kind: "reject";
			reason: RejectionReason;
			/** Route diagnostics are retained only after settlement simulation executes. */
			simulationRan: boolean;
	  }
	| {
			kind: "simFailed";
			/** Whether settlement simulation executed, rather than only metadata resolution. */
			simulationRan: boolean;
			simulationFailureParams?: SimulationFailureParams;
			revertReason?: string;
	  };

/** Validates a single proposal. Returns null to skip (retry next tick). */
export interface ValidateProposal {
	validate(proposal: Proposal): Promise<Verdict | null>;
	/** Called at the start of each new auction to clear stale per-auction state.
	 * Optional: implementations that have no per-auction state may omit it. */
	beginAuction?(): void;
	/** Pre-warms the escrow balance cache for the given addresses. Best-effort.
	 * Optional: implementations that have no balance cache may omit it. */
	prefetchBalances?(addresses: Address[]): Promise<void>;
	/** Read only a balance cached for this shared collection revision. */
	cachedBalance?(address: Address, revision: string): bigint | null;
}

/** Stub validator that accepts everything. Used for local dev and tests. */
export const acceptAll: ValidateProposal = {
	cachedBalance() {
		return 10n ** 30n;
	},
	async validate(proposal): Promise<Verdict> {
		return {
			kind: "accept",
			simulation: {
				gasUsed: 200_000n,
				estimatedGas: proposal.gasLimit ?? 200_000n,
				trampoline: "0x0000000000000000000000000000000000001234" as Address,
				sellToken: proposal.sellToken,
				buyToken: proposal.buyToken,
				simulationBuyAmount: proposal.quoteBuyAmount,
				sellTokenRefPrice: 10n ** 18n,
			},
		};
	},
};

/** Bound persisted diagnostics by Unicode characters; Postgres text cannot contain NUL. */
export function simulationRejectionReason(reason?: string): string {
	const characters = Array.from((reason || "execution reverted").replaceAll("\0", "\\0"));
	return characters.length > 200 ? `${characters.slice(0, 200).join("")}...` : characters.join("");
}
