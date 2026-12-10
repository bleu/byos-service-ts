# Frontier sub-solver

This executable routes ERC-20 sell orders on Base through Frontier V3. It
requests one exact-in quote from Frontier SOR per order and supports split
paths, multiple hops, and ERC-4626 buffers. Buy orders and native ETH token
addresses are outside this provider's scope. WETH is supported as an ERC-20.

Each proposal transfers the sell token to the Frontier Vault, swaps through
`AggregatorBatchRouter`, and forwards the buy-token balance from the Trampoline
to `GPv2Settlement` with the shared Enso sweep. These calls execute atomically,
and the sweep clears its token allowance. The shared bidder simulates settlement
before submission and signs equal `minBuyAmount` and `quoteBuyAmount`.

Copy [the example environment file](../../.env.frontier-subsolver.example)
and set the Base RPC, BYOS URL, TrampolineFactory, and a funded sub-solver key.
`GPV2_SETTLEMENT` and `WEIROLL_CONTRACT` default to their Base deployments.
The RPC needs `eth_simulateV1` with state overrides or the shared trace fallback.

Run with `DISCOVERY_METHOD=orderbook` for polling the Base orderbook, `aws` for
AWS-backed auction discovery, or `solve` for authenticated auction pushes to
`POST /solve`. All three modes expose `GET /healthz`.

```sh
pnpm --filter @byos/frontier-subsolver... build
node --env-file=.env.frontier-subsolver apps/frontier-subsolver/dist/index.js
```

The development Compose profile is also available.

```sh
FRONTIER_ENV_FILE=.env.frontier-subsolver docker compose --profile frontier-subsolver up --build frontier-subsolver
```

The fork test exercises the signed Trampoline route against the Base Frontier
and Enso deployments. Use an archive-capable Base RPC for the fork.

```sh
RUN_ONCHAIN_TESTS=1 BASE_FORK_RPC_URL=https://base.gateway.tenderly.co \
  pnpm test:onchain tests/onchain/src/frontier-settlement.test.ts
```
