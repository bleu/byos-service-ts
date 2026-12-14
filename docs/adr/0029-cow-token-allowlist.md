# CoW token allowlist refresh

Status: accepted

Spec: docs/shared/design-document.md#gatekeeping
      apps/byos/openapi.yml#/components/schemas/RejectionReason

## Context

BYOS accepts signed routes from permissionless sub-solvers. Checking the order's
endpoint token identities independently of route simulation limits admission to
tokens already represented in CoW's published lists. The desired policy is broad:
curated, auxiliary, RWA, LP and legacy lists all count, rather than requiring
membership in a single curated list. Token metadata and retained images do not
express that membership.

## Decision

Use an independently scheduled BullMQ worker because upstream downloads have
different timing and failure modes from financial recovery and balance refresh.
Share a persisted, versioned snapshot in Redis and keep local membership sets for
admission and selection. This keeps GitHub and Redis reads out of membership
checks on the solve path, while Pub/Sub and resynchronization after reconnect
allow every replica to observe changes.

Fetch each complete union from one immutable upstream revision and publish it
atomically. A distributed lease covers startup downloads as well as scheduled
work, and publication verifies ownership so a late refresher cannot overwrite a
successor. Retaining the previous snapshot on failure trades temporary staleness
for availability without silently disabling admission. A cold deployment without
usable membership must wait for an initial snapshot or fail startup.

Check cached candidates again at selection because they can outlive a refresh.
Treat native buy markers through the chain's wrapped native token, following the
service's existing asset normalization. Membership concerns order endpoints;
arbitrary intermediate calls remain subject to the existing simulation boundary.

Operational behavior, configuration, and source scope live in
[Token allowlist operations](../operations/token-allowlist.md).
