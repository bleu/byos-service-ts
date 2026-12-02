# Simulation

Status: accepted; revised 2026-12-02 (BNB simulation time and replay context)

Sell-order quote-cap rationale superseded by [ADR-0024](0024-simulation-based-sell-pricing.md). Other decisions remain in effect.

Spec: docs/shared/design-document.md#simulation
      https://bleu.github.io/byos-docs/design-document#simulation

## Context

This ADR settles how proposals are simulated, how the gas result flows into scoring, and the continuous re-validation of active proposals.

Depends on: [ADR-0001](0001-proposal-api.md) (proposal lifecycle), [ADR-0002](0002-solver-engine.md) (solver engine scoring), [ADR-0019](0019-slippage-protection.md) (slippage gap check).

The design was proven end-to-end by a mainnet fork spike (COW-1181, 2026-07-27): a real orderbook order was settled through a freshly deployed trampoline from an unprivileged sender using only the two state overrides below.

## Decision

The simulation dispatch shape (`settle()` from a dummy submitter with two state overrides), the validation envelope, and the continuous re-validation loop are specified in the design document (see Spec link above). This ADR records the rationale and implementation-specific details.

### Why a full `settle()` simulation

Because the order is real, the user has genuinely approved the vault relayer and holds the sell tokens — no balance faking, no allowance faking, no per-token storage-slot detection. Everything runs at real addresses, so the trampoline's floor-and-sweep semantics behave exactly as production, and GPv2's own checks come along for free.

### RPC method: eth_simulateV1

Since COW-1297, simulation uses `eth_simulateV1` (Geth's `blockStateCalls` API) instead of `eth_estimateGas`. The reasons:

1. **Event logs are available.** `eth_simulateV1` returns the logs emitted during simulation, including the Trampoline's `Executed(_orderUidHash, _delta, _floor, _ceiling)` event. `_delta` is the actual buy-token amount the route delivered to the settlement — the authoritative simulation result that backs the clearing price.
2. **Revert data is always present.** Reverts return `call.status == "0x0"` with revert data in `call.returnData` (and `call.error.data` as a fallback), giving a readable revert reason for debugging.
3. **Same trip count.** A single `eth_simulateV1` replaces a single `eth_estimateGas`.

The `stateOverrides` map in `eth_simulateV1` uses the Geth object format `{ [address]: { code?, stateDiff: { [slot]: value } } }` — stateDiff is an object keyed by slot, not an array.

### Why fall back to callTracer

Avalanche staging's dRPC endpoint returned HTTP 500 with JSON-RPC code 19 for
`eth_simulateV1`, including a plain USDC read. Public endpoints tested returned
method-not-found. The same dRPC endpoint supports `debug_traceCall` with
`callTracer`, event logs (`withLog`), and state overrides. This preserves observed
output rather than replacing it with the signed floor or quote.

Fallback is limited to HTTP 5xx, method-not-found, and the observed dRPC code 19
with its temporary-internal-error message. Reverts and invalid parameters do not
qualify. Explicit request retries are disabled so a fallback does not sit behind
viem's retry backoff. The trace has a two-second server execution timeout; network
latency is still governed by the existing HTTP transport timeout.

Estimate gas for the identical transaction before tracing, then supply that limit.
Avalanche's [gas accounting](https://build.avax.network/docs/rpcs/other/guides/txn-fees)
charges at least half the supplied gas limit: a large default tracing limit can
inflate reported usage enough to reject otherwise profitable proposals. Use the
trace root's `gasUsed`, which includes its descendants, rather than summing frames.
Only logs from successful call paths can supply the trampoline's `Executed` delta;
logs below reverted ancestors are discarded even when their parent caught the error.
A failed outer settlement or flash loan wrapper remains a simulation failure.

This adds two RPC requests only when the preferred method is unavailable. A trace
without a usable `Executed` event still cannot become a candidate. Gas estimation
alone is never enough to accept a proposal. Trace-fallback replay remains best-effort since
estimation and tracing each use `latest`. Replay assumes Avalanche uses the trace
path and other chains use `eth_simulateV1`, deriving this from `chainId`.

### Base state, simulated time, and replay context

On BNB, fetch the latest block header and pin `eth_simulateV1` to that block
number, with `blockOverrides.time = base.timestamp + 1`. This deliberately tests
near-current route viability rather than inheriting the RPC's implicit +12-second
time advance. Other chains retain their existing default time policy.

The distinction matters for time-sensitive price providers. Historical replay of
the first 50 December 1 `simFailed` records reproduced twelve
`PriceProviderFailed(bytes)` diagnostics with the RPC's default +12 seconds.
Changing only time to base+1 removed that error in all twelve; nine simulations
then succeeded, while three hit independent route failures. This does not prove
those nine routes would remain valid until mining, and the simulation is not a
promise of a twelve-second execution horizon. Geth documents the default at
https://geth.ethereum.org/docs/interacting-with-geth/rpc/ns-eth#eth_simulatev1.

Avalanche staging's RPC rejected explicit block numbers with `unsupported block
number`. Preserve `latest` for non-BNB chains. When `eth_simulateV1` returns its
synthetic block header, persist its actual timestamp and base-state number;
the base-state number is the simulated number minus one. This avoids recording
the preliminary observed head as if it were the actual parent when `latest`
advances between calls. On BNB the pinned header and explicit timestamp are also
available if the RPC omits result headers.

Keep the existing diagnostic fields: `chainId`, `blockNumber`, `timestamp`,
sender, target, calldata, and state overrides. `blockNumber` always identifies
the state block to load for replay, not the synthetic EVM child block. For
example, a BNB simulation built on end-of-block 100 stores `blockNumber: "100"`.
The legacy name `simulationFailureParams` still covers accepted candidates.
No new replay fields or database migration are needed.

The admin Tenderly request loads end-of-base-block state (`transaction_index: -1`)
and restores the saved timestamp. Derive the EVM block number from `chainId`:
for Avalanche use the loaded block number (the trace context); for other chains
use loaded block number +1 (the `eth_simulateV1` child context).

Historical records, headerless non-BNB RPC results, and `latest`-based
trace/estimation fallbacks remain approximate: they lack the full original block
context. In particular their timestamp is an observed wall-clock reference, not
a claim about an EVM header. Reorgs, other unrecorded header/transaction defaults,
and simulator differences can still prevent exact replay.

### simulationBuyAmount: the effective clearing price

`simulationBuyAmount` is the `_delta` field from the Trampoline `Executed` event — the buy-token amount the route actually delivered during simulation. It is stored on the proposal and used as the effective clearing price at `/solve` time:

```
effectiveBuyAmount = min(simulationBuyAmount, quoteBuyAmount)
```

Using the minimum guards against two failure modes:
- **Route over-promise**: if the simulation delivered less than `quoteBuyAmount`, the clearing price was inflated. Using `simulationBuyAmount` corrects it.
- **Route improvement**: if the simulation delivered more than `quoteBuyAmount`, the sub-solver already committed to `quoteBuyAmount` on-chain and the extra tokens stay in the settlement as BYOS-owned slippage. The min keeps the commitment semantics intact.

`effectiveBuyAmount` is used everywhere a clearing-price commitment is needed: `/solve` scoring, fill-constraint checks, and the clearing price array returned to the driver.

A missing `Executed` event (log not emitted during simulation) rejects the proposal with `SimulationMissingExecutedEvent` — treated as a simulation failure. A proposal with `simulationBuyAmount = null` (pre-feature row or escrow-only rejection) falls back to `quoteBuyAmount`.

### Gap check: pre-simulation slippage guard

Before dispatching `eth_simulateV1`, the validator runs a cheap gap check that rejects proposals where `minBuyAmount` is too far below `quoteBuyAmount` ([ADR-0019](0019-slippage-protection.md)). This catches routes committing to large negative-slippage executions before they consume an RPC slot.

### What the simulation does not model

The encoder sets `executedAmount` to the proposal's fill amount and `clearingPrices` to `[quoteBuyAmount, sellAmount]`. The driver's real transaction subtracts the gas cut and substitutes its own per-trade prices, then applies protocol fees. Neither is threaded through the encoder: the gas is the same (same tokens, same interactions, same trade, same storage touched), and the divergence is one-directional — the real transaction pays the user less than the simulated one, never more.

### The two state overrides

- **Authenticator** (resolved once via `settlement.authenticator()`, cached): code override with `AnyoneAuthenticator`, so any `from` passes the solver allowlist.
- **Escrow**: a `state_diff` write granting `SUBMITTER_ROLE` to the dummy. The Escrow inherits **non-upgradeable** OpenZeppelin v5 `AccessControl`, so `_roles` lives at plain storage slot 5: the slot is `keccak256(pad32(account) ++ keccak256(pad32(role) ++ pad32(5)))`. This is NOT the ERC-7201 namespaced slot the upgradeable variant uses.

Once a production submitter address holds `SUBMITTER_ROLE` on-chain, both overrides become unnecessary.

### Order data: auction routing fields versus signed trade fields

Validation now reads the auction state populated by `/solve` (the per-auction proposal model), rather than fetching orders from the orderbook. That avoids another network dependency during the auction window, but the driver may normalize the native buy token to its wrapped address. Routing fields therefore cannot always be copied verbatim into a signed settlement trade.

For wrapped-native buys, local simulation tests the native-token candidate against the EIP-712 digest embedded in the order UID. Only an exact digest match restores the native sentinel in a temporary simulation order. This avoids confusing native buys with orders actually signed to buy the wrapped token, works independently of the signing scheme, and adds no IO. Envelope checks, pricing, proposal tokens, and persisted results retain the auction's routing addresses.

The local `settle()` encoder also appends the wrapped-native withdrawal after the trampoline interactions and before payout. This mirrors the driver's default native-token management, which BYOS's standalone simulation bypasses. The `/solve` response leaves unwrap insertion to the driver; inserting it there as well could withdraw twice.

### Gas in scoring: simulated gas + 30k buffer

Gas comes from `call.gasUsed` in the `eth_simulateV1` response. The 30k buffer is unchanged: the full-settle estimate already covers intrinsic gas and the entire settlement path, so it only absorbs warm/cold storage differences and driver batching variance. Proposals without `gas_used` (not yet simulated) are skipped by `/solve`.

### Trampoline resolution

`TrampolineFactory.addressOf(sub_solver)` at validation time, cached per sub-solver (CREATE2 addresses are deterministic and never change).

### Hooks

Order hooks are included in simulation for accurate gas estimates (COW-1243). The `/solve` response does NOT include hooks — the driver appends them itself. **Known trade-off:** gas is overestimated for non-first fills of hooked orders because the order cache always includes pre-interactions.

### Error handling: defer on transport errors, fail on reverts

- **Simulation reverts** (`call.status == "0x0"`): proposal is permanently dropped with `SimFailed`.
- **Missing Executed event**: rejected with `SimulationMissingExecutedEvent` (terminal).
- **Transport errors** (RPC timeout, DNS failure): deferred, retried next tick.
- **Trampoline resolution errors**: same deferral policy.
- **Orderbook errors**: order 404 rejects (`OrderNotFound`); buy-token price 404 on a sell order rejects (`ProposedSlippageOutrange` — cannot assess the gap); transient errors defer.

## Alternatives rejected

### A. Settlement calls itself with a fake `settle()`

Rejected: users approve the **VaultRelayer**, not the settlement, so the `transferFrom` reverts on real mainnet state.

### B. ERC-20 balance state overrides on the trampoline

Rejected: detecting the balance slot of an arbitrary ERC-20 is fragile per-token probing with ongoing maintenance (different Solidity layouts, Solady, proxies).

### C. Trampoline code override at the user's address

Rejected: under floor-and-sweep semantics, "the instance" would be the user, so the sweep drags the user's pre-existing buy-token balance into the floor delta.

### D. `simulateExecute()` on the trampoline

Rejected: new audit surface on the contracts, a synthetic call shape instead of the real settlement.

### E. Keep eth_estimateGas

Rejected (COW-1297): `eth_estimateGas` does not return event logs, so there is no way to read `_delta` from the `Executed` event. Switching to `eth_simulateV1` is the minimum change needed to observe what the route actually delivered.

### F. SettlementNegativeSlippage check from the settlement's buy-token delta

Considered and dropped (COW-1297): once the clearing price is set to `min(simulationBuyAmount, quoteBuyAmount)`, the settlement can only receive exactly `simulationBuyAmount` buy tokens (what the route delivered). A `SettlementNegativeSlippage` check based on the settlement's delta would always pass when `simulationBuyAmount >= minBuyAmount` and always fail when `simulationBuyAmount < minBuyAmount` — which is already covered by the Trampoline's own floor check reverting the simulation. So the separate check is redundant.

## Consequences

- **`POST /proposals` carries no token addresses.** The orderbook is the source of truth.
- **The orderbook is a runtime dependency of validation.** If it is down, proposals defer (they are not rejected).
- **Proposals without simulation are invisible to `/solve`.** Correct — without chain connectivity, proposals cannot be meaningfully scored or settled.
- **`simulationBuyAmount` is stored per proposal.** Null for proposals validated before this feature or rejected before reaching simulation.
- **RPC load scales with active proposals.** Bounded per proposal by the ingestion lifetime cap ([ADR-0013](0013-proposal-lifecycle-and-retention.md)).
- **Hooked orders are supported** (COW-1243).
- **Anvil integration tests** are deferred to COW-1165.

### Why resolve and simulate the flash loan router

A direct settlement call cannot establish flash loan viability or measure borrowing and
repayment gas. Flash loan proposals therefore use the same dedicated router path as
the driver, preserving the order's pre/post hooks and checking the outer call result.
This extends the original direct-settlement decision above. No loan balances or
allowances are fabricated.

Deployment metadata is resolved once at startup so GitHub availability never enters
auction latency. A bounded fetch and the canonical fallback keep deployment registry
outages from disabling proposal processing. An environment override supports local
and custom deployments. The configured driver must use the same router. The fallback
is an address resolution policy, not proof of a deployment or its authorization.

General Atomic Bundles use a different contract interface and require preservation of
opaque wrapper chains. Until that path is implemented, declining these orders at both
validation and selection avoids bidding a settlement that omits required operations.

### Persist bounded revert diagnostics

Logging a decoded revert without persisting it left `simFailed` rows unhelpful for
SQL analysis. Store that diagnostic in the existing `rejection_reason` text column
and audit event rather than adding another reason field. Decode standard Solidity
errors and known Trampoline errors; retain unknown or malformed revert bytes as hex.
Use the RPC message, then `execution reverted`, only when revert bytes are absent.
Bound stored text to the first 200 Unicode characters plus `...` on truncation,
and escape NUL because Postgres text cannot store it. Apply the bound at ingestion
so validator verdicts, competitive classification, and runtime logs retain the
original diagnostic. Historical null rows are not reconstructed automatically.
