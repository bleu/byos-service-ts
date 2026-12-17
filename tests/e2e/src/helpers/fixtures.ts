import {
	createWalletClient,
	http,
	keccak256,
	stringToHex,
	type Transport,
	type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { anvilMainnet } from "./clients.js";
import { ACCOUNTS, CONFIG } from "./config.js";

// Deterministic test-only identities let e2e:up seed isolated accounts in advance.
function identity(name: string) {
	const key = keccak256(stringToHex(`byos-e2e:${name}`));
	return { key, address: privateKeyToAccount(key).address };
}
export function fixtureWallet(identity: {
	key: `0x${string}`;
}): WalletClient<Transport, typeof anvilMainnet, ReturnType<typeof privateKeyToAccount>> {
	return createWalletClient({
		account: privateKeyToAccount(identity.key),
		chain: anvilMainnet,
		transport: http(CONFIG.rpcUrl),
	});
}
export const SCENARIO_SUB_SOLVERS = {
	subSolver: identity("scenario-happy"),
	subSolver2: identity("scenario-simulation"),
	subSolver3: identity("scenario-expiry"),
	subSolver4: identity("scenario-unprofitable"),
	subSolver5: identity("scenario-settled"),
	lateSubSolver: identity("scenario-late"),
};
export const HOOK_TRADER = identity("permit-trader");
export interface E2eFixture {
	trader: { key: `0x${string}`; address: `0x${string}` };
	subSolver: { key: `0x${string}`; address: `0x${string}` };
	seedUsdc: bigint;
	seedWeth: bigint;
	/** Escrow collateral topped up at seed time; tests that drain it restore it. */
	seedEscrow: bigint;
	permitOnly: boolean;
}

const ETH = 10n ** 18n;
/** Default collateral for a sub-solver that bids on a handful of orders at once. */
const DEFAULT_ESCROW = 2n * ETH;
// Each in-flight bid reserves its full signed gas allowance (ADR-0028) until the
// outcome worker resolves it, so the stress sub-solvers keep hundreds of 1M-gas
// bids reserved at once.
const STRESS_ESCROW = 10n * ETH;
export const SCENARIO_FIXTURES = Object.fromEntries(
	Object.entries(SCENARIO_SUB_SOLVERS).map(([name, subSolver], index) => [
		name,
		{
			trader:
				[
					ACCOUNTS.trader,
					ACCOUNTS.trader2,
					ACCOUNTS.trader3,
					ACCOUNTS.trader4,
					ACCOUNTS.trader5,
					ACCOUNTS.trader5,
				][index] ?? ACCOUNTS.trader5,
			subSolver,
			seedUsdc: index === 0 ? 20_000_000_000n : 3_000_000_000n,
			seedWeth: 0n,
			seedEscrow: DEFAULT_ESCROW,
			permitOnly: false,
		},
	]),
) as Record<keyof typeof SCENARIO_SUB_SOLVERS, E2eFixture>;
/** Identities for the escrow debit, pause, gas budget and collateral tests. */
export const FINANCIAL_IDENTITIES = {
	revertTrader: identity("financial-revert-trader"),
	revertSubSolver: identity("financial-revert"),
	shortfallTrader: identity("financial-shortfall-trader"),
	shortfallSubSolver: identity("financial-shortfall"),
	bystanderTrader: identity("financial-bystander-trader"),
	bystanderSubSolver: identity("financial-bystander"),
	gasTrader: identity("financial-gas-trader"),
	gasTightSubSolver: identity("financial-gas-tight"),
	gasGenerousSubSolver: identity("financial-gas-generous"),
	collateralTrader: identity("financial-collateral-trader"),
	collateralCappedSubSolver: identity("financial-collateral-capped"),
	collateralFallbackSubSolver: identity("financial-collateral-fallback"),
	marketMover: identity("financial-market-mover"),
	transferRecipient: identity("financial-transfer-recipient"),
	pauseOperator: identity("financial-pause-operator"),
};

/**
 * Collateral the capped sub-solver needs to cover one large bid but not two.
 * A bid on an order worth at least 25 ETH reserves the full MIN_COLLATERAL
 * (0.01 ETH) as its penalty cap plus its priced gas allowance.
 */
export const CAPPED_ESCROW = 16n * 10n ** 15n;

const FINANCIAL_FIXTURES = {
	financialRevert: {
		trader: FINANCIAL_IDENTITIES.revertTrader,
		subSolver: FINANCIAL_IDENTITIES.revertSubSolver,
		seedUsdc: 40_000_000_000n,
		seedWeth: 0n,
		seedEscrow: DEFAULT_ESCROW,
		permitOnly: false,
	},
	financialShortfall: {
		trader: FINANCIAL_IDENTITIES.shortfallTrader,
		subSolver: FINANCIAL_IDENTITIES.shortfallSubSolver,
		seedUsdc: 40_000_000_000n,
		seedWeth: 0n,
		seedEscrow: DEFAULT_ESCROW,
		permitOnly: false,
	},
	financialBystander: {
		trader: FINANCIAL_IDENTITIES.bystanderTrader,
		subSolver: FINANCIAL_IDENTITIES.bystanderSubSolver,
		seedUsdc: 3_000_000_000n,
		seedWeth: 0n,
		seedEscrow: DEFAULT_ESCROW,
		permitOnly: false,
	},
	financialGasTight: {
		trader: FINANCIAL_IDENTITIES.gasTrader,
		subSolver: FINANCIAL_IDENTITIES.gasTightSubSolver,
		seedUsdc: 3_000_000_000n,
		seedWeth: 0n,
		seedEscrow: DEFAULT_ESCROW,
		permitOnly: false,
	},
	financialGasGenerous: {
		trader: FINANCIAL_IDENTITIES.gasTrader,
		subSolver: FINANCIAL_IDENTITIES.gasGenerousSubSolver,
		seedUsdc: 3_000_000_000n,
		seedWeth: 0n,
		seedEscrow: DEFAULT_ESCROW,
		permitOnly: false,
	},
	financialCollateralCapped: {
		trader: FINANCIAL_IDENTITIES.collateralTrader,
		subSolver: FINANCIAL_IDENTITIES.collateralCappedSubSolver,
		seedUsdc: 110_000_000_000n,
		seedWeth: 40n * ETH,
		seedEscrow: CAPPED_ESCROW,
		permitOnly: false,
	},
	financialCollateralFallback: {
		trader: FINANCIAL_IDENTITIES.collateralTrader,
		subSolver: FINANCIAL_IDENTITIES.collateralFallbackSubSolver,
		seedUsdc: 110_000_000_000n,
		seedWeth: 40n * ETH,
		seedEscrow: DEFAULT_ESCROW,
		permitOnly: false,
	},
} satisfies Record<string, E2eFixture>;

export const E2E_FIXTURES = {
	standard: {
		trader: ACCOUNTS.trader,
		subSolver: ACCOUNTS.subSolver,
		seedUsdc: 20_000_000_000n,
		seedWeth: 3n * 10n ** 18n,
		seedEscrow: STRESS_ESCROW,
		permitOnly: false,
	},
	stress: {
		trader: ACCOUNTS.trader,
		subSolver: ACCOUNTS.subSolver2,
		seedUsdc: 20_000_000_000n,
		seedWeth: 3n * 10n ** 18n,
		seedEscrow: STRESS_ESCROW,
		permitOnly: false,
	},
	hooks: {
		trader: HOOK_TRADER,
		subSolver: ACCOUNTS.subSolver,
		seedUsdc: 5_000_000_000n,
		seedWeth: 0n,
		seedEscrow: DEFAULT_ESCROW,
		permitOnly: true,
	},
	...SCENARIO_FIXTURES,
	...FINANCIAL_FIXTURES,
};
