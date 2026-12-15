# Auction forwarding

Configured sub-solver endpoints receive the original auction with the shared bearer.
Redirects are errors, including redirects to internal listeners. An outgoing request
ends at the auction deadline or after 30 seconds, whichever is sooner.

Replicas share a Redis forwarding claim for each auction ID for ten minutes. Duplicate
requests can still use normal local selection; the forwarding claim does not discard
or flush a request's candidates. Quote requests without IDs are independent.

The latest auction ID survives Redis state expiry/cleanup. Older requests cannot
replace newer auction state or the persisted gas price. This assumes the driver's
auction IDs increase. If the driver database is deliberately reset, stop all writers
and review/reset the auction ID markers in Redis and service_state together before
restarting. Do not reset these markers during normal operation.

Run the service in production mode with the bearer/submitter configuration required
by existing PR #194 when that PR lands on main. Authentication does not replace the
outgoing redirect restriction. Apply migration 0025 before starting these HTTP writers.
