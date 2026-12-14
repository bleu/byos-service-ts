# Token allowlist operations

BYOS requires both order endpoint tokens to appear in the union of positive token
lists published under `cowprotocol/token-lists/src/public`, matched by chain ID
and case-insensitive address. This includes CoW defaults, CoinGecko, Uniswap, RWA,
LP-token lists, legacy lists, and the chain-specific testnet list where applicable.
A token can qualify through any one source; the two endpoints need not share a
source. Symbols, images, permit data, supply data, warnings, rankings, and addresses
inside bridge or underlying-token metadata do not confer membership. The native
buy marker uses the configured chain's wrapped native token membership.

An order whose endpoint is absent is rejected with HTTP 400 `ProposalRejected`,
description `TokenNotAllowed`, before escrow validation and settlement simulation.
The rejection is recorded without route payloads. `/solve` also excludes cached
candidates whose endpoints have since been removed, including quote requests.
Intermediate route tokens and contracts are not restricted by this check.

## Scheduling and storage

`TOKEN_LIST_REFRESH_INTERVAL_SECS` defaults to 3600. A dedicated BullMQ
`token-list-refresh` queue uses global concurrency one and three attempts with
exponential backoff starting at 60 seconds. A Redis lease also serializes cold
startup downloads, with an ownership check before publication.

Each refresh resolves the current `main` revision, discovers all list files from
that immutable tree, and downloads them from the same revision. Unchanged
revisions avoid list downloads. HTTP requests have 15-second deadlines and the
whole download has a two-minute deadline; at most four files download concurrently.
All selected sources must parse and succeed before the replacement is published.
Truncated discovery, malformed files, missing files, and an empty chain union
retain the previous snapshot and produce a refresh failure log. Every list file
and snapshot is bounded in size.

The snapshot is stored without a TTL at `byos:token-lists:<chainId>:snapshot`, with
its upstream revision, publication generation, update time, source paths and
addresses. Publication and notification are atomic. Every replica keeps a local
set, subscribes to updates, and reloads persisted state after reconnect. Membership
checks perform no network IO. A late notification cannot roll back a replica.

Startup subscribes before loading persisted state. If no valid snapshot exists,
it downloads one before accepting traffic. Concurrent cold replicas wait for the
first publisher; a failed initial download or a 125-second wait without a usable
snapshot fails startup. An existing snapshot permits restart during an upstream
outage. The Redis persistence and backup policy therefore also covers this data.
The runtime image and production Compose health checks allow a 150-second startup
grace period for a cold download.

## Upstream changes and failures

The source is the public CoW repository; no GitHub credentials are required.
Allow outbound HTTPS to `api.github.com` and `raw.githubusercontent.com`. API rate
limits and outages are handled as refresh failures. Failed BullMQ jobs and logs
provide the operational record; inspect snapshot `updatedAt` and revision when
investigating freshness. There is no automatic expiry of the last valid snapshot.

Removal from one list does not revoke a token that remains in another, including
legacy lists. Listing is an eligibility rule, not a guarantee of liquidity or
safe token behavior. Existing proposal validation and simulation still apply.
