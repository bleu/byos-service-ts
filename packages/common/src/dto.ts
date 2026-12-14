import { z } from "zod";

// --- Wire grammar ---
// Mirrors the Rust edge parsers (byos dto.rs): amounts are decimal strings —
// hex must not silently read as a number (ADR-0005) — and byte strings are
// hex with an optional 0x prefix and an even digit count. An empty amount
// reads as zero, an upstream ruint behaviour the Rust tests pin.

const U256_MAX = 2n ** 256n - 1n;

export const u256String = z
	.string()
	.max(78, "expected at most 78 decimal digits")
	.regex(/^\d*$/, "expected a decimal string")
	// zod v3 still runs refinements when the regex failed, so guard again
	// before BigInt, which throws on non-decimal input.
	.refine(
		(s) => s.length > 78 || !/^\d*$/.test(s) || BigInt(s || "0") <= U256_MAX,
		"value past U256 maximum",
	);

export const hexString = z
	.string()
	.regex(/^(0x)?[0-9a-fA-F]*$/, "expected hex digits")
	.refine(
		(s) => (s.length - (s.startsWith("0x") ? 2 : 0)) % 2 === 0,
		"expected an even number of hex digits",
	);

// --- Interaction ---

export const interactionSchema = z.object({
	target: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
	value: u256String,
	callData: hexString,
});

export type DtoInteraction = z.infer<typeof interactionSchema>;

// --- Create Proposal ---

const addressString = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/, "expected a checksummed or lowercase EVM address");

export const createProposalRequestSchema = z.object({
	orderUid: z.string().regex(/^(0x)?[0-9a-fA-F]{112}$/, "expected 56 hex bytes"),
	sellToken: addressString,
	buyToken: addressString,
	sellAmount: u256String,
	minBuyAmount: u256String,
	quoteBuyAmount: u256String,
	gasLimit: u256String.refine(
		(value) => value.length <= 78 && /^\d+$/.test(value) && BigInt(value) > 0n,
		"gasLimit must be positive",
	),
	interactions: z.array(interactionSchema),
	validUntil: u256String,
	nonce: u256String,
	signature: hexString,
	/** Required when the sub-solver is an EIP-1271 contract signer. Absent for
	 * EOA sub-solvers (address is recovered from the ECDSA signature). See ADR-0020. */
	subSolverAddress: addressString.optional(),
});

export type CreateProposalRequest = z.infer<typeof createProposalRequestSchema>;

export const createProposalResponseSchema = z.object({
	id: z.number(),
});

export type CreateProposalResponse = z.infer<typeof createProposalResponseSchema>;

// --- Status ---

export const Status = {
	Submitted: "submitted",
	Rejected: "rejected",
	Settled: "settled",
	SettleFailed: "settleFailed",
	SimFailed: "simFailed",
	Cancelled: "cancelled",
	Lost: "lost",
	/** In-memory only — never written to the proposals table.
	 * Used in GET responses for sub-solvers polling their in-memory proposals. */
	Candidate: "candidate",
} as const;

export type Status = (typeof Status)[keyof typeof Status];

export const statusSchema = z.enum([
	Status.Submitted,
	Status.Rejected,
	Status.Settled,
	Status.SettleFailed,
	Status.SimFailed,
	Status.Cancelled,
	Status.Lost,
	Status.Candidate,
]);

/** Whether the proposal can never become executable again. */
export function isTerminalStatus(status: Status): boolean {
	switch (status) {
		case Status.Rejected:
		case Status.Settled:
		case Status.SettleFailed:
		case Status.SimFailed:
		case Status.Cancelled:
		case Status.Lost:
			return true;
		default:
			return false;
	}
}

// --- Rejection Reason ---

export const RejectionReason = {
	InsufficientEscrow: "InsufficientEscrow",
	ExposureCapExceeded: "ExposureCapExceeded",
	UnsupportedOrder: "UnsupportedOrder",
	/** The order sells and buys the same asset, including native/wrapped native. */
	NoSameAssetOrders: "NoSameAssetOrders",
	AmountMismatch: "AmountMismatch",
	TokenMismatch: "TokenMismatch",
	OrderNotFound: "OrderNotFound",
	Unprofitable: "Unprofitable",
	/** @deprecated Historical response value; no longer emitted by validation. */
	TradeValueCapExceeded: "TradeValueCapExceeded",
	/** Another sub-solver's proposal was selected by BYOS for the same order at /solve time. */
	SubsolverOutbid: "SubsolverOutbid",
	/** An external solver won the CoW auction — the on-chain settlement reverted with "GPv2: order filled". */
	SolverOutbid: "SolverOutbid",
	/** The gap between minBuyAmount and quoteBuyAmount exceeds the configured bps or native-token cap. */
	ProposedSlippageOutrange: "ProposedSlippageOutrange",
	/** Simulation succeeded but the trampoline did not emit an Executed event. */
	SimulationMissingExecutedEvent: "SimulationMissingExecutedEvent",
	/** The Trampoline deployment is absent from finalized chain state; retry after finality. */
	TrampolineNotFinalized: "TrampolineNotFinalized",
	/** A required token native price is unavailable — cannot evaluate a native-value guard. */
	NativePriceUnavailable: "NativePriceUnavailable",
	/** @deprecated Historical response value; pending siblings no longer block validation. */
	InflightPriceUnavailable: "InflightPriceUnavailable",
	/** Proposal arrived after the auction window closed or with an order not in the current auction. */
	AuctionClosed: "AuctionClosed",
	/** Proposal was submitted to the driver but the settlement outcome is unknown
	 * (abandoned, not settled within the observation window). */
	UnknownOutput: "UnknownOutput",
	/** The driver cancelled this settlement; no settlement transaction hash is implied. */
	DriverCancelled: "DriverCancelled",
	/** The settlement transaction reverted on-chain. */
	SettlementReverted: "SettlementReverted",
} as const;

export type RejectionReason = (typeof RejectionReason)[keyof typeof RejectionReason];

export const rejectionReasonSchema = z.enum([
	RejectionReason.InsufficientEscrow,
	RejectionReason.ExposureCapExceeded,
	RejectionReason.UnsupportedOrder,
	RejectionReason.NoSameAssetOrders,
	RejectionReason.AmountMismatch,
	RejectionReason.TokenMismatch,
	RejectionReason.OrderNotFound,
	RejectionReason.Unprofitable,
	RejectionReason.TradeValueCapExceeded,
	RejectionReason.SubsolverOutbid,
	RejectionReason.SolverOutbid,
	RejectionReason.ProposedSlippageOutrange,
	RejectionReason.SimulationMissingExecutedEvent,
	RejectionReason.TrampolineNotFinalized,
	RejectionReason.NativePriceUnavailable,
	RejectionReason.InflightPriceUnavailable,
	RejectionReason.AuctionClosed,
	RejectionReason.UnknownOutput,
	RejectionReason.DriverCancelled,
	RejectionReason.SettlementReverted,
]);

// --- Proposal Metadata ---

export const proposalMetadataSchema = z.object({
	id: z.number(),
	subSolver: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
	validUntil: z.string(),
	status: statusSchema,
});

export type ProposalMetadata = z.infer<typeof proposalMetadataSchema>;

// --- Get Proposal Response ---

export const getProposalResponseSchema = z
	.object({
		id: z.number(),
		subSolver: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
		orderUid: z.string(),
		sellAmount: z.string(),
		minBuyAmount: z.string(),
		quoteBuyAmount: z.string(),
		gasLimit: z.string().nullable(),
		estimatedGas: z.string().nullable().optional(),
		validUntil: z.string(),
		status: statusSchema,
		rejectionReason: z.string().optional(),
		settlementTxHash: z.string().optional(),
		penaltyTxHash: z.string().optional(),
	})
	.superRefine((proposal, ctx) => {
		const reason = proposal.rejectionReason;
		if (reason === undefined) return;
		if (proposal.status === "simFailed") {
			if (Array.from(reason).length > 203)
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["rejectionReason"],
					message: "Simulation reason exceeds 203 characters",
				});
		} else if (!rejectionReasonSchema.safeParse(reason).success) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["rejectionReason"],
				message: "Unknown rejection reason",
			});
		}
	});

export type GetProposalResponse = z.infer<typeof getProposalResponseSchema>;

// --- List Proposals Response ---

export const listProposalsResponseSchema = z.object({
	proposals: z.array(proposalMetadataSchema),
});

export type ListProposalsResponse = z.infer<typeof listProposalsResponseSchema>;
