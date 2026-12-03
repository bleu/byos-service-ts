import type { Proposal as ContractProposal, SettlementInteraction } from "@byos/common";
import {
	type ContractInteraction,
	type CowOrder,
	encodeSettle,
	type SettlementWrapper,
} from "@byos/common";
import { type Address, concat, type Hex, keccak256, numberToHex, pad, toHex } from "viem";

export const DUMMY_SUBMITTER: Address = "0x1111111111111111111111111111111111111111";

/** Vendored AnyoneAuthenticator bytecode — returns true for all isSolver() calls. */
const ANYONE_AUTHENTICATOR_CODE: Hex =
	"0x6080604052348015600e575f5ffd5b50600436106026575f3560e01c806302cc250d14602a575b5f5ffd5b603b6035366004604f565b50600190565b604051901515815260200160405180910390f35b5f60208284031215605e575f5ffd5b813573ffffffffffffffffffffffffffffffffffffffff811681146080575f5ffd5b939250505056fea164736f6c634300081e000a";

/** keccak256("SUBMITTER_ROLE") — must match the Escrow contract. */
const SUBMITTER_ROLE: Hex = "0xe1a65d1a914580ff6931bc952f0fb26573e9282358a4458bceb9ccc6d923d041";

/**
 * Storage slot of AccessControl._roles mapping in the Escrow:
 * plain slot 5, after ERC20's five slots (non-upgradeable OZ v5 layout).
 */
const ROLES_MAPPING_SLOT = 5;

export interface SimulationParams {
	settlement: Address;
	authenticator: Address;
	escrow: Address;
	trampoline: Address;
	trampolineFactory: Address;
	subSolver: Address;
	order: CowOrder;
	proposal: ContractProposal;
	route: readonly ContractInteraction[];
	signature: Hex;
	preInteractions: readonly SettlementInteraction[];
	postInteractions: readonly SettlementInteraction[];
	/** When provided, used as the simulation sender instead of DUMMY_SUBMITTER.
	 * The address must already hold SUBMITTER_ROLE on the Escrow — no state
	 * override is emitted for it. */
	submitter?: Address;
	/** Optional wrapper (e.g. FlashLoanRouter) that wraps the settle() calldata
	 * and changes the simulation target address. */
	wrapper?: SettlementWrapper;
}

/**
 * State override entry for eth_simulateV1.
 * stateDiff uses { [slot]: value } object format (Geth's simOpts shape),
 * not the array format used by eth_estimateGas.
 */
export interface SimulationStateOverride {
	address: Address;
	code?: Hex;
	stateDiff?: Record<Hex, Hex>;
}

export interface SimulationResult {
	/** The contract address to call (settlement or wrapper). */
	to: Address;
	calldata: Hex;
	stateOverride: SimulationStateOverride[];
}

/**
 * Computes AccessControl._roles[SUBMITTER_ROLE].hasRole[account]:
 * keccak256(pad32(account) ‖ keccak256(pad32(role) ‖ pad32(5)))
 */
function submitterRoleSlot(account: Address): Hex {
	const roleDataSlot = keccak256(
		concat([SUBMITTER_ROLE, pad(numberToHex(ROLES_MAPPING_SLOT), { size: 32 })]),
	);
	return keccak256(concat([pad(account, { size: 32 }), roleDataSlot]));
}

/** Builds the simulation parameters for eth_estimateGas with state overrides. */
export function buildSimulation(
	params: SimulationParams,
): SimulationResult & { submitter: Address } {
	const settleCalldata = encodeSettle(
		params.order,
		params.proposal,
		{ address: params.trampoline, factory: params.trampolineFactory, subSolver: params.subSolver },
		params.route,
		params.signature,
		params.preInteractions,
		params.postInteractions,
	);

	// When a wrapper is present (e.g. FlashLoanRouter), wrap the settle()
	// calldata and target the wrapper contract instead of the settlement.
	const to = params.wrapper?.address ?? params.settlement;
	const calldata = params.wrapper ? params.wrapper.encode(settleCalldata) : settleCalldata;

	const submitter = params.submitter ?? DUMMY_SUBMITTER;

	const stateOverride: SimulationResult["stateOverride"] = [];

	// When using a real submitter address, skip all state overrides: the address
	// already holds SUBMITTER_ROLE on the Escrow and is on the solver allowlist,
	// making the simulation fully production-faithful.
	// With the dummy submitter, override both the authenticator (AnyoneAuthenticator
	// so isSolver() returns true) and the escrow role storage slot.
	if (!params.submitter) {
		stateOverride.push(
			{
				address: params.authenticator,
				code: ANYONE_AUTHENTICATOR_CODE,
			},
			{
				address: params.escrow,
				stateDiff: { [submitterRoleSlot(submitter)]: pad(toHex(1), { size: 32 }) },
			},
		);
	}

	return { to, calldata, stateOverride, submitter };
}
