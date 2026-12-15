# On-chain e2e tests

Settlement tests that deploy BYOS contracts to a local Anvil instance and
verify that encoded settlement calldata is accepted by the real GPv2Settlement
contract.

## What's tested

| Test | Status |
|------|--------|
| Chain fixture boots with BYOS contracts | Implemented |
| ERC-5267 instance fields hash to the deployed DOMAIN_SEPARATOR | Implemented |
| Sub-solver presignature simulation with real balances and approvals, no user signature | Implemented |
| Partial fill settlement (50% + 30%) | Implemented |
| Native-buy payout through trampoline and unwrap (full and partial fills) | Implemented |
| Hooks settlement via HooksTrampoline | Placeholder (TODO) |
| Partial fills with hooks | Placeholder (TODO) |

## Prerequisites

1. **Anvil** -- install via [Foundry](https://book.getfoundry.sh/getting-started/installation):
   ```sh
   curl -L https://foundry.paradigm.xyz | bash
   foundryup
   ```

2. **Offline-mode state file** -- the tests load Anvil with a pre-built chain
   state that contains GPv2Settlement, WETH, USDC, and other contracts at
   their mainnet addresses. The state file lives in the [byos-service](https://github.com/bleu/byos-service) repo:
   ```sh
   cd ../byos-service
   git submodule update --init
   ```
   Alternatively, set `ANVIL_STATE_PATH` to the absolute path of
   `anvil-state.json`.

3. **Contract artifacts** -- the Escrow bytecode is vendored in
   `tests/onchain/artifacts/Escrow.json` (sourced from
   [byos-contracts](https://github.com/bleu/byos-contracts)). The HooksTrampoline
   bytecode is in `artifacts/HooksTrampoline.json`.

   `contracts-artifacts.json` records the shared source revision for the Trampoline
   ABI, signing vectors, and Escrow bytecode. Regenerate them together from a clean
   contracts checkout so its embedded factory and Trampoline stay consistent:

   ```sh
   forge test --root "$BYOS_CONTRACTS_DIR" --match-contract Eip712Vectors
   pnpm sync:contracts "$BYOS_CONTRACTS_DIR"
   ```

## Running

Tests are **skipped by default** -- they require Anvil and the state file.
Enable them with:

```sh
RUN_ONCHAIN_TESTS=1 pnpm vitest run --project onchain
```

Or run them in watch mode:

```sh
RUN_ONCHAIN_TESTS=1 pnpm vitest --project onchain
```

## Architecture

```
tests/onchain/
  artifacts/        # Contract bytecode artifacts (Escrow, HooksTrampoline)
  src/
    chain.ts        # Anvil spawner + Escrow CREATE2 deployment
    settlement.test.ts  # Settlement verification tests
```

The chain fixture:
1. Strips transaction history from the state file (so any Anvil version works)
2. Spawns Anvil on a random free port with `--load-state`
3. Deploys the Escrow via the CREATE2 singleton factory (which also deploys
   TrampolineFactory)
4. Returns client handles and addresses for the tests to use

## What's still needed for hooks tests

The hooks settlement tests (`it.todo`) need:
- HooksTrampoline deployment via CREATE2 (bytecode is available in artifacts)
- EIP-2612 permit signing for USDC (to grant vault-relayer allowance via pre-hook)
- Settlement calldata with pre/post interactions routed through HooksTrampoline

### Binance buy-token sweep (BNB fork)

This test uses deployed Enso contracts on a disposable Anvil fork, rather than
loading the offline-mode state. It requires an explicit BNB RPC URL:

```sh
RUN_ONCHAIN_TESTS=1 BNB_FORK_RPC_URL=https://bsc-dataseed.bnbchain.org \
  pnpm test:onchain tests/onchain/src/binance-buy-token-sweep.test.ts
```

The test executes the generated approval, dynamic balance transfer, and
revocation in one Multicall3 transaction with the same ordinary-CALL semantics
as the trampoline. It checks nonzero and zero balances, allowance cleanup, and
rollback on a subsequent failing call. It never broadcasts to BNB mainnet.

Run the focused presignature regression with a local state snapshot:

```sh
RUN_ONCHAIN_TESTS=1 ANVIL_STATE_PATH=/absolute/path/to/anvil-state.json \
  pnpm test:onchain tests/onchain/src/subsolver-presign.test.ts
```

It executes through GPv2Settlement and the VaultRelayer, confirms that missing
approval or balance prevents simulation, and checks that successful measurement
neither persists a presignature nor consumes the user's balance or allowance.

## Debit collection persistence

`debit-collections.test.ts` runs the production Escrow operator and non-settlement
penalty worker against a disposable, unforked Anvil instance and an isolated
Postgres database. It covers partial and zero collection, actual escrow balances,
financial records, repeated processing, and top-ups after an absorbed shortfall.
It requires Anvil and Postgres, without the offline-mode state or CoW stack:

```sh
RUN_ONCHAIN_TESTS=1 pnpm test:onchain tests/onchain/src/debit-collections.test.ts
```

The separate `artifacts/debit-collections-escrow.json` fixture contains only the
constructor ABI and creation bytecode needed for deployment. Its `source` field
records the merged contracts revision. Regenerate it from a clean checkout of
that revision; the service ABI continues to drive all deposit and debit calls:

```sh
forge build --root "$BYOS_CONTRACTS_DIR" --skip test --skip script
contracts_commit=$(git -C "$BYOS_CONTRACTS_DIR" rev-parse HEAD)
jq --arg commit "$contracts_commit" \
  '{source: {repository: "https://github.com/bleu/byos-contracts", commit: $commit}, abi: [.abi[] | select(.type == "constructor")], bytecode: .bytecode.object}' \
  "$BYOS_CONTRACTS_DIR/out/Escrow.sol/Escrow.json" > tests/onchain/artifacts/debit-collections-escrow.json
pnpm exec biome format --write tests/onchain/artifacts/debit-collections-escrow.json
```
