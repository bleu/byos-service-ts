# Trampoline deployment finality and settlement recovery

Status: accepted

Spec: docs/shared/design-document.md#topology
      docs/shared/design-document.md#settlement-crafting
      docs/shared/design-document.md#rejection-semantics

## Context

A successful deposit and settlement simulation observe a particular chain state.
An ordinary reorg can remove the deposit transaction and its Trampoline deployment
before settlement executes. Computing the CREATE2 address does not establish that
it contains code. CoW runs interactions through low-level calls, so calling the
empty address succeeds without executing the signed route or its delivery floor.
An adequately funded settlement can pay the user from buffers and leave their
sell tokens at the counterfactual instance address, claimable after deployment.
Neither an honest route nor a successful pre-reorg simulation prevents this loss.

## Decision

Require finalized deployment at proposal admission to avoid making recently
created instances eligible while their deployment can ordinarily be orphaned.
Read code directly rather than tracking deposit receipts: deposits and escrow
transfers can both deploy an instance, and direct factory deployment is public.
A positive observation can be reused within a validator bound to a fixed chain
and factory because Trampoline code is immutable and has no destruction path.
Do not cache absent code or silently substitute a weaker block tag on RPC failure.
Keep collateral reads and route simulation current; historical collateral can
miss withdrawals and historical route state cannot price current liquidity.

Also include the factory's existing idempotent deployment function in the
settlement. Admission is an off-chain observation and cannot enforce execution
state. This recovers a missing deployment atomically without changing contracts
or moving RPC onto `/solve`. Use one shared encoder for simulation and solutions
so normal factory-call gas is included in scoring.

This contradicts contracts ADR-0003 (no in-settlement deployment guard): its
rejected alternative becomes necessary because an absent instance can silently
succeed instead of producing the infrastructure revert it assumed.

This replaces the earlier specification policy that settlement assumes the
instance exists and treats deposit reorgs only as infrastructure failures. The
companion specification update makes deployment finality and recovery explicit;
it does not change the signed proposal or Trampoline execution authority.

## Consequences

Sub-solvers must deploy before submitting short-lived proposals and retry after
finality when admission returns `TrampolineNotFinalized`. RPC providers must
support finalized code reads. Only successful observations are cached, so
provider failure cannot admit an unchecked instance.

The normal settlement pays for an additional factory existence check. An unusual
redeployment costs more gas than that check and can exhaust the transaction's
gas limit; atomic reversion then protects user funds and buffers. The factory
and CoW settlement themselves remain trusted deployed infrastructure.

## Validation

Unit coverage checks admission before and after finality, positive-only caching,
and RPC failure without fallback. The on-chain regression simulates a valid
settlement, orphans deployment with an Anvil snapshot revert, reproduces buffer
loss with the previous encoding, and verifies that the guarded encoding restores
deployment and preserves buffers. An under-delivering route must revert deployment,
funding, and user transfers together.
