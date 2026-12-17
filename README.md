# BYOS Service

A **Bring Your Own Solver** service for [CoW Protocol](https://cow.fi/) — accepts settlement proposals from permissionless external sub-solvers, validates them, and answers the CoW driver's `/solve` auction with the best route per order.

See [`docs/shared/`](docs/shared/) for the normative BYOS specification, domain glossary, and design document. Read [`CONTEXT.md`](CONTEXT.md) for this implementation's architecture. Read [`AGENTS.md`](AGENTS.md) for contributor conventions.

## Repo structure

| Path | Description | Status |
|------|-------------|--------|
| `apps/byos` | Main BYOS service (proposal API + solver engine + background jobs) | Complete |
| `apps/baseline-subsolver` | Baseline reference sub-solver (Uniswap V2 routing, orderbook polling) | Complete |
| `packages/common` | Shared types: EIP-712, ABIs, DTOs, settlement encoding | Complete |
| `tests/integration` | API integration tests (proposal lifecycle, /solve, /notify) | Complete |
| `tests/e2e` | End-to-end tests (order → proposal → settlement on Anvil) | Complete |
| `docs/adr` | Architecture decision records (14 ADRs) | Complete |
| `docs/reference` | CoW Protocol background (slashing, auctions, CIPs) | Complete |

## Quick start

### Prerequisites

- Node.js 22+
- pnpm 10+
- Docker (for Postgres + Redis)

### Setup

```bash
# Install dependencies
pnpm install

# Start dev services (Postgres + Redis)
docker compose up -d

# Build all packages
pnpm build

# Run tests
pnpm test
```

### Running the service

```bash
# Copy and edit environment config
cp .env.example .env

# Start the BYOS service
pnpm --filter @byos/byos start
```

The service starts two HTTP listeners:
- **Public API** (port 9585) — sub-solver facing: `/proposals` CRUD
- **Internal API** (port 9586) — driver facing: `/solve`, `/notify`

## Development commands

| Command | Description |
|---------|-------------|
| `pnpm build` | Build all packages and apps |
| `pnpm test` | Run unit tests |
| `pnpm test:db` | Run database-tier tests only |
| `pnpm test:integration` | Run API integration tests (in-process, no Docker) |
| `pnpm lint` | Check code with Biome |
| `pnpm lint:fix` | Auto-fix lint issues |
| `pnpm typecheck` | Type-check with `tsc -b` |
| `pnpm format` | Format code with Biome |
| `pnpm lint:openapi` | Validate OpenAPI spec |
| `pnpm dev` | Start Postgres + run byos in watch mode |
| `pnpm e2e:up` | Start the full e2e stack (Anvil + CoW services + BYOS) |
| `pnpm e2e:seed` | Restore seeded E2E balances, approvals, collateral, and Trampolines |
| `pnpm e2e:down` | Tear down the e2e stack and remove volumes |
| `pnpm test:e2e` | Run end-to-end tests (requires `e2e:up` first) |

### End-to-end tests

The e2e tests exercise the complete round-trip: GPv2 order submission, BYOS proposal, autopilot auction, driver settlement, and on-chain execution against a local Anvil fork with the full CoW Protocol stack running in Docker.

```bash
# Start the stack (builds Docker images, deploys contracts, waits for healthy)
pnpm e2e:up

# Run the tests
pnpm test:e2e

# Tear down when done (removes containers + volumes)
pnpm e2e:down
```

To reset the stack (e.g. after contract changes):

```bash
pnpm e2e:down && pnpm e2e:up
```

`e2e:up` automatically seeds the E2E fixtures through real contract calls:
trader balances, VaultRelayer approvals, 2 ETH of collateral per sub-solver,
and deployed Trampolines. The shared trader gets 20000 USDC and 3 WETH; scenario
traders use separate accounts. A dedicated permit trader starts with zero
allowance so the hook test proves the permit supplies it. The tests perform
read-only setup checks. Rerun `pnpm e2e:seed` to top up consumed balances without
restarting the stack; already sufficient balances are left alone.

All full-stack test files emit `[e2e-timing]` milestones for setup, admission,
settlement, and verification. `durationMs` is time since the previous milestone;
`elapsedMs` is time since the scope started.

The stress test retains 70 orders by default. BYOS currently bids single-order
solutions, so these settle over multiple auctions. For a smaller local burst:

```bash
E2E_STRESS_ORDERS=6 pnpm vitest run --project e2e --no-file-parallelism happy-path-stress
```

The e2e stack is defined in [`docker-compose.e2e.yml`](docker-compose.e2e.yml) (BYOS-specific services) layered on top of the [`offline-mode`](https://github.com/bleu/cow-offline-mode) submodule (Anvil chain, orderbook, autopilot, driver). Contract addresses are baked into the Anvil state via [`offline-mode/scripts/byos/deploy-byos-contracts.sh`](offline-mode/scripts/byos/deploy-byos-contracts.sh).

## Technology stack

| Concern | Tool |
|---------|------|
| Runtime | Node.js |
| Web framework | Hono (two apps on separate ports) |
| Database | Drizzle ORM + PostgreSQL |
| Background jobs | BullMQ (Redis) |
| Blockchain | viem |
| Validation | Zod |
| Logging | pino |
| Build | tsup (apps) / tsc (packages) |
| Tests | Vitest |
| Lint + format | Biome |

## Deployment

For production deployment, see [`docs/deploy.md`](docs/deploy.md).

## Configuration

All configuration is via environment variables. See [`.env.example`](.env.example) for the full list with defaults.

Required:
- `DATABASE_URL` — PostgreSQL connection string
- `REDIS_URL` — Redis connection string (default: `redis://localhost:6379`)
- `CHAIN_ID` — execution network chain ID; signing uses the deployment-time chain ID returned by ERC-5267
- `TRAMPOLINE_FACTORY` — TrampolineFactory contract address

Optional (enables blockchain validation):
- `RPC_URL` — JSON-RPC endpoint (without this, validation uses AcceptAll)
- `OPERATOR_PRIVATE_KEY` — enables Track A penalty loop

## Architecture

```
Sub-solver → POST /proposals → [Submitted]
                                     ↓ (background validation)
                               [Active] or [Rejected]
                                     ↓
Driver → POST /solve → score proposals → return best solution
Driver → POST /notify → [Settled] / [SettleFailed] / [Active]
```

The service runs three BullMQ background jobs:
1. **Validation** (every 12s) — escrow check + settlement simulation
2. **Retention sweep** (every 5m) — deletes terminal proposals after retention window
3. **Penalty** (every 12s) — Track A escrow debits for reverted settlements

## Documentation

- [`CONTEXT.md`](CONTEXT.md) — Domain glossary, architecture, risk classes
- [`AGENTS.md`](AGENTS.md) — Agent/contributor guidelines and conventions
- [`docs/adr/`](docs/adr/) — Architecture decision records
- [`docs/shared/`](docs/shared/) — Shared BYOS specification (submodule → [bleu/byos-docs](https://github.com/bleu/byos-docs))
- [`apps/byos/openapi.yml`](apps/byos/openapi.yml) — Proposal API specification

## Related repositories

- [`bleu/byos-docs`](https://github.com/bleu/byos-docs) — Shared BYOS specification (submodule at `docs/shared/`)
- [`bleu/byos-contracts`](https://github.com/bleu/byos-contracts) — Escrow, Trampoline, TrampolineFactory (Foundry)
- [`cowprotocol/services`](https://github.com/cowprotocol/services) — CoW backend (driver/autopilot)
- [`cowdao-grants/offline-mode`](https://github.com/cowdao-grants/offline-mode) — Offline CoW stack for e2e testing

## License

[GPL-3.0-or-later](LICENSE)

### Flash loan orders

BYOS simulates dedicated CoW FlashLoanRouter orders, including their pre/post hooks
and loan repayment. At startup it resolves the router for `CHAIN_ID` from
[CoW networks.json](https://github.com/cowprotocol/flash-loan-router/blob/main/networks.json).
Fetch/parse failures or missing/invalid entries use
`0x9da8b48441583a2b93e2ef8213aad0ec0b392c69`. `FLASH_LOAN_ROUTER` optionally
overrides this for local/custom deployments. Enable flash loans in the CoW driver
and configure the same router there. Verify the router is deployed for the selected
settlement and authorized as a solver, and the submitter has solver authorization
and Escrow `SUBMITTER_ROLE`. Simulating with a real `SUBMITTER_ADDRESS` checks the
actual authorization rather than the dummy authenticator override.

General Atomic Bundle wrapper orders are currently rejected as `UnsupportedOrder`
and skipped by `/solve`; support for the dedicated flash loan router does not imply
support for `wrappedSettle` chains.

## Signed proposal gas budgets

New proposals require positive decimal-string `gasLimit`, signed as the final
`ProposalData` field after `nonce`. It bounds measured Trampoline execute-body gas;
BYOS prices the full signed allowance plus simulated settlement overhead and the
30,000 gas buffer for scoring, gas cuts, and collateral exposure.
See [ADR-0028](docs/adr/0028-signed-execution-gas-budget.md).

This schema needs a new immutable contract generation and fresh signatures. Drain
old submissions before cutover; retain old configuration for financial reconciliation.
Historical proposal rows retain NULL limits and their original event decoder. This
source change performs no deployment or live migration.

Regenerate local artifacts with `pnpm sync:contracts /path/to/byos-contracts` after
building/testing that checkout. Provenance is recorded in `contracts-artifacts.json`.

## Proposal signing domains

Proposal signers use their Trampoline instance's `eip712Domain()`, with that instance as `verifyingContract`. `readByosDomain` reads the frozen fields; `makeProposalDomainResolver` resolves the instance from the configured factory. Do not substitute the current RPC chain ID after a fork. Every proposal POST requires `subSolverAddress`, including EOA proposals, so the service can resolve the domain before verifying the signature.

API read and HTTP cancellation signatures use the factory's `eip712Domain()` instead. The factory has no `domainSeparator()` hash getter; only instances expose `DOMAIN_SEPARATOR()`. The domain version (`0.1`) identifies signing compatibility rather than the BYOS application release.

Roll out the instance-domain contracts, service, and sub-solvers together on a new deployment generation. Update addresses and re-sign proposals. Revoke every old-generation Escrow submitter to retire the old instances; redeploying alone does not revoke old signatures. The shared specification documents the migration procedure.
