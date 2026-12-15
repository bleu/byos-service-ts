# Contract artifact provenance

Status: accepted; revised for the TypeScript service

## Context

Escrow embeds factory creation code, which embeds Trampoline creation code. Updating
only an ABI can leave local chain fixtures executing an older contract generation.
The previous Rust/submodule workflow is superseded by this repository's vendored
TypeScript ABI, test vectors and Escrow artifact.

## TypeScript implementation

This repository vendors TypeScript ABIs, contract-generated signing vectors, and
an Escrow artifact that embeds the factory and Trampoline. Domain introspection
is tested against the deployed instance's separator. The original Rust submodule
workflow is superseded by the generation procedure below.

## Decision

`contracts-artifacts.json` records one source repository and commit for generated
artifacts. Run `pnpm sync:contracts /path/to/byos-contracts` from the service root
against a clean checkout of that revision. The script builds locally, regenerates
the complete Trampoline ABI and tuple components, copies signing vectors, and
writes the Escrow ABI and bytecode used by on-chain tests. Generate vectors in the
contracts repo first with `forge test --match-contract Eip712Vectors`.

The ABI and bytecode remain vendored so ordinary builds need neither Foundry nor
a contracts checkout. The offline e2e setup copies this same Escrow artifact into
its disposable offline-mode fixture before baking local state. No independent
nested artifact pin can silently retain old Trampoline bytecode.

## Alternatives considered

- Hand-editing interface fields alone misses embedded deployment bytecode.
- Generating at every service build makes Foundry a dependency of ordinary builds.
- Recording revisions in scattered comments lets provenance drift independently.

## Consequences

A contract-generation update includes the manifest, ABI, vector and bytecode diffs.
The manifest may point to a companion contracts PR while under review; releases
must retain a reachable source commit. Regeneration is local and performs no
broadcast or deployment. Updating artifacts does not update any live address.
