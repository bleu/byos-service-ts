# Deployment environments

`deploy.json` declares stable logical project names and active services. It uses
JSON, so the deployment host needs only Python's standard library to parse it.
Duplicate keys are rejected.
Postgres and Redis are implicit. Dependencies must be declared explicitly.
Project renames and volume migrations are outside this deployment system.

Compose project names always use `byos-<project>`. Manifest keys, env directories,
pnpm arguments and saved-state keys keep the logical name:

| Manifest key / CLI argument | Env directory | Compose project |
|---|---|---|
| `bnb-prod` | `env/bnb-prod/` | `byos-bnb-prod` |
| `bnb-staging` | `env/bnb-staging/` | `byos-bnb-staging` |
| `avax-staging` | `env/avax-staging/` | `byos-avax-staging` |
| `avax-prod` | `env/avax-prod/` | `byos-avax-prod` |
| `base-staging` | `env/base-staging/` | `byos-base-staging` |
| `base-prod` | `env/base-prod/` | `byos-base-prod` |

Do not add the prefix to manifest keys or rename the env directories. This mapping
is used for configuration, container ownership, logs and deployment. Removal uses
the actual Compose name retained in the project's saved snapshot.

Create an ignored `env/<project>/` directory for each declared project:

```text
env/bnb-prod/
  .env
  .env.byos
  .env.admin
  .env.fynd
  .env.fynd-subsolver
  .env.binance-subsolver
```

Only files for active services are required. Every project that runs Fynd must
explicitly set `FYND_CHAIN` and `FYND_TYCHO_URL` in its `.env.fynd`; neither has
a default. For BNB, set `FYND_CHAIN=bsc` and
`FYND_TYCHO_URL=tycho-fynd-bsc.propellerheads.xyz`. For Base, use `base` and
`tycho-fynd-base.propellerheads.xyz`, or a dedicated endpoint. Projects without
Fynd do not need these settings.

BYOS deployments must also set `SETTLEMENT_ADDRESS` explicitly. Deployment
preflight checks that admin and sub-solvers match BYOS chain and contract
configuration for every project, regardless of its name or network.

Shared `.env` values:

```dotenv
POSTGRES_PASSWORD=replace-me
REDIS_PASSWORD=replace-me
POSTGRES_HOST_PORT=55432
REDIS_HOST_PORT=56379
BYOS_PUBLIC_HOST_PORT=59585
BYOS_INTERNAL_HOST_PORT=59586
FYND_HOST_PORT=53000
ADMIN_HOST_PORT=53001
FYND_SUBSOLVER_HOST_PORT=53002
BINANCE_SUBSOLVER_HOST_PORT=53003
```

Assign different host ports to staging, for example add 10000 to each production
port. Every active binding must have an explicit port. Shared credentials must be
nonempty. Use URL-safe database/Redis passwords because Compose constructs URLs
from them. Container listener ports must match the Compose targets.

The BYOS runtime image sets `NODE_ENV=production` for staging and production.
Each project's `.env.byos` must contain a nonblank `SOLVE_BEARER_TOKEN` and a valid
`SUBMITTER_ADDRESS` before deployment. Configure the driver with the same token;
the submitter must be the actual settlement transaction origin with the Escrow's
`SUBMITTER_ROLE`. Missing settings stop BYOS at startup.

Service configuration is described in [the deployment guide](deploy.md),
`.env.example`, `.env.fynd-subsolver.example`, and
`.env.binance-subsolver.example`. Fynd’s file must include `FYND_CHAIN` and
`FYND_TYCHO_URL`. The startup shell expands them inside the container; they are
not Compose interpolation inputs. Do not copy secrets into documentation or
commit them.

Compose interpolation and container env files are resolved per project in a clean
environment. Env files use Compose dotenv syntax, never executable shell code.
For direct inspection, avoid printing resolved configuration (it contains secrets):

```bash
PROJECT=bnb-prod docker compose --env-file env/bnb-prod/.env \
  -f docker-compose.prod-local.yml config --quiet
```

Internal API, admin dashboard, Postgres, Redis and sub-solver listeners require
appropriate host network/firewall restrictions. Network changes are deferred;
the existing machine must enforce the internal listener and Tailscale boundaries
specified by the shared specification and ADR-0016.

## Operator commands

Local prerequisites: Python 3.10+, Bash, OpenSSH, rsync, pnpm. The Hetzner host
needs Git, Python 3.10+, Bash, Docker Engine and recent
Docker Compose supporting `config --no-env-resolution` (v2.39.1 and v5.7.1 are tested).
The SSH user must be able to use Docker without sudo and fetch commits using its
read-only GitHub deploy key. The checkout must have no tracked modifications.

Set only connection settings in the ignored local root `.env`:

```dotenv
DEPLOY_HOST=your-host
DEPLOY_USER=bleu
# Optional, default shown:
DEPLOY_PATH=/home/bleu/byos-service-ts
```

Your existing local `env/<project>/` directories can then be synchronized:

```bash
pnpm push-secrets                 # entire env/, preserves remote-only files
pnpm pull-secrets                 # entire env/, preserves local-only files
pnpm check-ports                  # all declared projects, no container changes
pnpm build-remote                 # resolve origin/main once; build on Hetzner
pnpm build-remote <full-sha>       # explicit revision, no CI claim
pnpm deploy bnb-prod              # current manifest services and dependencies
pnpm deploy bnb-prod byos admin   # selected services; never implies removal
pnpm logs bnb-prod byos --tail 100
pnpm delete-remote-env bnb-staging # only that env directory, no container changes
```

`pnpm build-remote` initially requires these scripts to exist at the requested
remote revision. Before PR 2 merges, test its full pushed branch commit explicitly
with `pnpm build-remote <full-pr-commit-sha>`. The bootstrap fetches that commit
and runs its scripts. A subsequent default build selects remote `origin/main`,
so use an explicit commit until the scripts reach main.

Use `bash scripts/release-remote.sh <full-sha> --all` to build and deploy the entire
manifest with one lock. CI calls this only after checks pass. Server-only entry
points `scripts/build-server.sh <sha>` and `scripts/deploy-server.sh --all`
acquire the same lock. All builds stay on Hetzner. No images are pushed to a
registry. Deploy-only checks the checkout, revision labels and both recorded image
IDs; incomplete builds require another complete build before deployment.

State and the shared lock live at `<checkout-parent>/.byos-deployment-state/`,
outside Git. The directory is mode 0700; state files are mode 0600 because they
contain resolved secrets. Keep this state for recovery. Do not edit or delete it
to bypass validation. Compose errors are suppressed because diagnostics can
contain secrets; investigate the host privately on failure. Build output streams
normally. Logs can contain application data and release their lock before following.

Every deployment preflights all declared projects. It resolves env files with no
ambient shell configuration, checks required credentials and active host ports,
and checks cross-project conflicts and host occupancy before container changes.
The resulting configuration is reused for deployment, with image IDs pinned.
Application startup still performs full Zod validation. Existing containers are
recognized by exact Compose project/service labels. For example, the admin port
for `bnb-prod` can belong to a container labelled project `byos-bnb-prod` and
service `admin`, even before the first managed deployment. Similar container names,
a different service label, or a project such as `byos-bnb-prod-other` cannot claim
that port. Preflight does not adopt containers or write management state; a
successful deployment records the declared project. Only recorded projects are
eligible for later manifest-removal reconciliation.

Existing managed snapshots using an unprefixed Compose project require explicit
migration before deployment; the scripts fail instead of creating a second project
and abandoning the old one. Port checks remain read-only.

## Reusing existing data volumes

Default volume names follow the Compose namespace, such as
`byos-bnb-prod_postgres-data` and `byos-bnb-prod_redis-data`. To keep legacy staging
data, set these optional values in **local** `env/bnb-staging/.env`, then run
`pnpm push-secrets` before merging/enabling the next automated release:

```dotenv
POSTGRES_VOLUME_NAME=byos-prod-local_postgres-data
REDIS_VOLUME_NAME=byos-prod-local_redis-data
```

The values must match the volumes mounted by staging's existing Postgres and
Redis containers. Production keeps its own default `byos-bnb-prod_*` volumes.
Before changing containers, deployment compares the resolved named volumes with
existing mounts, including stopped containers, and fails on a mismatch. It never
silently replaces an existing data mount with a fresh volume. `pnpm check-ports`
checks configuration and port ownership; this additional data-mount check happens
during deployment. No volume is renamed, copied or deleted by this setting.
Do not share a database or Redis data volume between projects.

Only `--all` reconciles explicit manifest removals. It removes deleted services
from retained projects, and runs `down` for removed managed projects, preserving
named volumes. Old snapshots allow teardown even after an env directory is gone.
Missing configuration for a declared project fails preflight and never requests
teardown. An explicit empty `projects` object removes all managed projects.
Manual service selections never remove other services or projects.

Per-project state records in-progress operations before Compose runs and records
success after it finishes. A failure leaves recovery metadata and preserves the
previous successful-release record. Fix the cause and retry the same release;
there is no automatic rollback. Removing a project's env directory while it is
still declared makes its next deployment fail until configuration is restored.
Secret sync never deletes destination-only files and does not change containers.

Run helper regressions with `pnpm test:deployment`. The Compose tests require a
recent CLI but no Docker daemon; the concurrency test uses the same OS file lock as releases. Dummy fixtures are
used throughout, never operator env files.

`pnpm test:deployment:context` additionally requires Docker Engine + BuildKit.
It exports tiny synthetic build contexts using each production Dockerfile's
ignore rules and asserts that dummy shared and service env markers are excluded.
It never sends real operator env files to the builder.

The shared service image's default health probe targets BYOS on port 9585.
Compose overrides it for both sub-solvers with `GET /healthz` on their own HTTP
listeners (Fynd 3001, Binance 3002). These listeners start after initialization
and proposal synchronization in all discovery modes: `orderbook`, `aws` and
`solve`. `SOLVE_PORT` configures the listener even in polling modes; the Compose
Binance service explicitly sets it to 3002. Host port mappings are unchanged.

The health endpoint is unauthenticated and returns only `{"status":"ok"}`. It
checks startup completion and event-loop responsiveness, not RPC, Binance, Fynd
or orderbook availability on each probe, and does not submit orders. In solve
mode, `POST /solve` still requires the configured bearer token. Polling modes
expose only the health route. Compose waits for these HTTP checks along with
BYOS/Postgres/Redis health checks. Real health checks also avoid the older Compose
`--wait` bug with explicitly disabled checks; no host-wide Compose upgrade is
needed for this change.

## Automatic releases

`.github/workflows/deploy.yml` calls the existing lint/test workflows after a push
to `main`. Only after both succeed does the deployment job read environment
secrets from `byos-deploy` and invoke the shared release command with `github.sha`.
Configure `HETZNER_SSH_PRIVATE_KEY`, `DEPLOY_HOST`, and `DEPLOY_USER` there.
`DEPLOY_HOST` must contain the Generic's Tailscale address, not its public address. The
SSH key must authorize the `bleu` account on Hetzner; the machine separately needs
a read-only GitHub deploy key to fetch repository commits. Keep required reviewers
and wait timers disabled. Allow `main` and `dev` in the environment's deployment
branch policy.

Configure the shared identity in the
[Tailscale trust credentials settings](https://login.tailscale.com/admin/settings/trust-credentials)
with these values:

- Issuer: `https://token.actions.githubusercontent.com`.
- Subject: the exact value returned by the command below. The repository uses
  GitHub's immutable subject prefix; a name-only subject will not match its tokens.
- Scope: `auth_keys`, restricted to `tag:ci-bleu`.
- Custom claim rule: `ref` matches `refs/heads/*`. Use the GitHub environment's
  deployment branch policy to restrict this shared identity to `main` and `dev`.
- Copy the generated Client ID and audience into the GitHub environment
  `byos-deploy` **variables** `TAILSCALE_CLIENT_ID` and `TAILSCALE_AUDIENCE`.
  These identifiers are not secrets. No OAuth secret or reusable auth key is needed.

Retrieve the subject from GitHub instead of constructing it from repository names:

```bash
gh api repos/bleu/byos-service-ts/actions/oidc/customization/sub \
  --jq '.sub_claim_prefix + ":environment:byos-deploy"'
```

The deploy job alone gets `id-token: write`. The pinned Tailscale action joins the
runner as an ephemeral device and removes it during cleanup. Existing tailnet policy
allows `tag:ci-bleu` to reach SSH on `tag:bleu-shared`; do not assign the broader
`tag:bleu-shared` identity to the runner. See the
[official federation guide](https://tailscale.com/docs/features/workload-identity-federation).
Missing identity variables fail before SSH with a configuration error.

Both production and staging deploy automatically. `.github/ssh_known_hosts` pins the
Generic's ED25519 host key under the `bleu-generic-deploy` alias, verified through
the existing trusted SSH connection. The runner maps the secret deployment host to
this alias in its private SSH configuration; no host address is committed.
When replacing the server, verify its new host key through a trusted channel before
updating this file; do not disable host key checks or discover the key at deploy time.
The workflow checks a fresh private SSH session before invoking the release command.
Builds remain on Hetzner.
Lint/test concurrency groups use distinct prefixes and cancel only PR checks,
so called deployment gates cannot cancel each other. GitHub serializes deployment
workflow runs and the server lock also coordinates manual callers. GitHub may
replace queued pending runs when many pushes arrive; each run that executes still
deploys only its own tested SHA. There is no production approval gate or rollback.

Merge the Compose/manifest PR first and the server-command PR second. Verify a
manual build and deployment with the actual env files before merging the CI PR,
whose merge enables automatic deployment. The test workflow also exercises helper
regressions and both synthetic build contexts without production secrets.


### Deploy staging from dev

`.github/workflows/deploy-staging.yml` verifies each pushed `dev` revision against
its merged PR, then runs lint and tests before releasing that SHA. Both workflows
use the same `byos-deploy` environment, SSH credentials, and Tailscale identity. The
`--staging` release under the shared host lock deploys manifest projects whose
names contain `staging`, currently BNB, Avalanche, and Base. It uses the same
cross-project preflight and leaves production projects and removal reconciliation
to full-manifest releases.

Before enabling staging deploys, verify that `byos-deploy` allows `dev` as well
as `main` and that the Tailscale identity accepts `refs/heads/dev`. An existing
`ref = refs/heads/main` rule needs the shared configuration above.

## Avalanche deployment preparation

`avax-staging` and `avax-prod` run BYOS, admin and the Binance sub-solver, plus
implicit Postgres and Redis. Fynd and the Fynd sub-solver remain BSC-only and are
not part of either Avalanche deployment. No Fynd env files or host-port variables
are required for these projects.

Before merging the manifest change, create **both** local directories with these
files, fill their values, and run `pnpm push-secrets`:

```text
env/avax-staging/
  .env
  .env.byos
  .env.admin
  .env.binance-subsolver
env/avax-prod/
  (the same four files)
```

- Set `CHAIN_ID=43114` in all three service env files. These are two isolated
  deployments on Avalanche C-Chain mainnet; the staging name does not select Fuji.
- Configure an Avalanche RPC endpoint and the correct Escrow, TrampolineFactory,
  operator key/roles and funded collateral for each deployment. Contract deployment
  and operator funding are prerequisites, managed in `bleu/byos-contracts`.
- BYOS derives Avalanche's settlement address, WAVAX and production orderbook URL
  from the pinned CoW SDK. Set `SETTLEMENT_ADDRESS`/`ORDERBOOK_URL` when an explicit
  deployment override is needed. Binance still requires `GPV2_SETTLEMENT` in its
  own env file; it must match BYOS's settlement.
- Configure the Binance credentials and discovery mode. For `solve`, set BYOS's
  `SUBSOLVERS_ENDPOINTS=http://binance-subsolver:3002/solve` and a matching
  `SUBSOLVER_BEARER` in BYOS and Binance. For `orderbook` or `aws`, set Binance's
  `DISCOVERY_URL` for the selected chain and environment instead. Never forward
  Avalanche auctions to the absent Fynd service.
- Set `COW_EXPLORER_URL` appropriately in BYOS and admin, including a staging
  override if needed. Their native amount labels and block-explorer links use the
  shared chain registry automatically.
- Set chain-appropriate gas, block-duration, collateral and slippage settings;
  do not carry BNB-specific economic values over without review. Avalanche uses
  ordinary slippage unless an explicit correlated-asset group is added later.
- In each shared `.env`, set `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, and all six
  active host-port values: `POSTGRES_HOST_PORT`, `REDIS_HOST_PORT`,
  `BYOS_PUBLIC_HOST_PORT`, `BYOS_INTERNAL_HOST_PORT`, `ADMIN_HOST_PORT`, and
  `BINANCE_SUBSOLVER_HOST_PORT`. All four projects must use distinct host bindings.
  New Avalanche deployments use their own default data volumes; do not reuse BNB
  volume overrides.

Confirm the host has sufficient disk and memory capacity, then run
`pnpm check-ports`. Merging deploys **all four** projects; missing Avalanche env
configuration blocks the release before changing any containers. Live Avalanche
quote/swap, simulation and `/solve` verification requires the configured contracts,
credentials and chain endpoints; unit tests do not substitute for this check.


Configuration loading first reads an uninterpolated Compose model, filters it to
manifest services, and only then resolves their env files and shared variables.
This ordering supports Compose v2.39.1, whose `--no-env-resolution` flag alone
still checks inactive env-file paths. Missing files for declared services continue
to fail preflight. Both the initial resolution and shared-variable inspection use
the filtered model, so AVAX never needs dummy Fynd files. CI runs deployment
regressions against both v2.39.1 and v5.7.1.

## Base deployments

Both Base projects run BYOS, admin, Fynd, Fynd sub-solver, Binance sub-solver,
Postgres and Redis. Prepare **both** env directories before merging a manifest
change: CI deploys every declared project on main. Do not commit their secrets.
Each directory needs `.env`, `.env.byos`, `.env.admin`, `.env.fynd`,
`.env.fynd-subsolver` and `.env.binance-subsolver`.

Set `FYND_CHAIN=base` and `FYND_TYCHO_URL=tycho-fynd-base.propellerheads.xyz`
in each project’s `.env.fynd` (or your dedicated Base Tycho endpoint). Use distinct
host ports in 1–65535, and retain separate default project volumes. Supply `TYCHO_API_KEY`
and a dedicated Base `RPC_URL` in `.env.fynd` when needed. Set `CHAIN_ID=8453`
in BYOS, admin and both sub-solvers. Base staging uses Base mainnet ETH too.

### Contract bindings

| Setting | Base staging | Base production |
|---|---|---|
| Escrow | `0x37e40b75405D5A21aa0133FB16e57c66aBb89D05` | `0x30729320BD36E6F0FD117A956921f6Fc3F34333A` |
| TrampolineFactory | `0xca4626FbdA6236F670d3167b98eeFa5C4e7fb1b6` | `0x934b5d82f45F154936E3f9e0aBc803d2fa4ad49c` |
| Settlement | `0xf553d092b50bdcbdded1a99af2ca29fbe5e2cb13` | `0x9008D19f58AAbD9eD0D60971565AA8510560ab41` |
| Submitter | `0xD8280CcfAEEA81b389fE4D3A05D1B2B30072e060` | `0x5C8aC8042A2dEd7AD192f0147C73ef1C00677E55` |

These are deployment references, not addresses enforced by the code: a later
contract generation must update the environment and this table together.

Set BYOS/admin `ESCROW_ADDRESS` to the same environment's Escrow, and set
BYOS/both sub-solvers `TRAMPOLINE_FACTORY` to its factory. Set BYOS
`SETTLEMENT_ADDRESS` explicitly, matching both sub-solvers' `GPV2_SETTLEMENT`.
The generic deployment preflight rejects mismatched chain IDs and contract
bindings across services. Fynd requires explicit chain and endpoint settings;
the sub-solver checks its sidecar chain at startup. Preflight does not check live roles.

Before release, use the Base RPC to read Escrow `TRAMPOLINE_FACTORY()` and factory
`ESCROW()` / `SETTLEMENT()` and confirm these bindings. Check `hasRole` on the
Escrow for the operator derived from `OPERATOR_PRIVATE_KEY` and every driver
submitter (including auxiliary EOAs). Configure `SUBMITTER_ADDRESS` if simulations
should use a real granted submitter. Fund the operator and deposit collateral for
each sub-solver on the corresponding Escrow.

Binance sweeping requires a Trampoline generation with `sweepToken` (contracts PR #50).
Configure its matching factory; existing immutable instances do not acquire the helper.
Set `SHOULD_SWEEP_BUY_TOKENS=false` to keep fixed minimum transfers on older instances.

### Auction and operational settings

BYOS defaults to the production orderbook `https://api.cow.fi/base`; staging must
set its intended `ORDERBOOK_URL` explicitly. Match each polling sub-solver's
`DISCOVERY_URL` to that environment. In solve mode, forward to both listeners:
`http://fynd-subsolver:3001/solve,http://binance-subsolver:3002/solve`, with a shared
`SUBSOLVER_BEARER`. Configure the matching driver `/solve` and `/notify` endpoints
and `SOLVE_BEARER_TOKEN`. Restrict internal/admin/database/Redis listeners to the
existing trusted network; configure the public ingress and dashboard URLs.

Use ETH-denominated collateral, rate-unit and slippage amounts. Set a Base gas
fallback in wei per gas (for example `DEFAULT_GAS_PRICE=10000000`, reviewed against
live RPC prices before release) and Base block duration in `BLOCK_DURATION_MS`.
Check `COW_EXPLORER_URL` for each environment. Slack headers identify chain 8453;
use separate channels if operators need to distinguish staging and production.
Base L1 data-fee accounting remains deferred; the gas fallback is L2-only.

After syncing envs and building the intended revision, run `pnpm check-ports`,
then `pnpm deploy base-staging`. Verify health, sidecar chain/router metadata,
proposal acceptance and driver notifications before promoting Base production.

## Avalanche staging on Kubernetes

The main-branch workflow can publish and promote a pair of ARM64 images for
Avalanche staging. It reuses the lint and test jobs from the Compose workflow.
Every image is checked locally on the runner and scanned before publication.
The release proposal updates both immutable digests in one
`bleu/bleu-infra` pull request.

Keep `BYOS_AVAX_STAGING_AUTO_PROMOTION_ENABLED` unset until Avalanche staging
has completed its cutover, the Kubernetes runtime is active in Argo CD and
`avax-staging` has been removed from the Compose deployment manifest. Then
enable the variable in this repository and in `bleu/bleu-infra`. Configure
`INFRA_APP_ID` and give this repository access to the existing organization
secret `INFRA_APP_PRIVATE_KEY`.

To publish a candidate without a release proposal, manually run
`Publish Kubernetes images` on `main` with `propose` disabled. After cutover,
enable `propose` to exercise the full release pipeline from a manual run.

## Avalanche staging no Kubernetes

O ambiente `avax-staging` é gerido pelo `bleu-infra`. Não o recoloque em
`deploy.json` sem congelar o runtime Kubernetes e reconciliar os dados.
Os dois bancos não podem ter escritores ativos em infraestruturas separadas.

Os demais cinco ambientes continuam no Compose. A retirada de um ambiente
do manifesto faz o reconciliador remover seus contêineres e preservar volumes.
O pipeline publica o par de imagens ARM64 e propõe seus digests no bleu-infra
quando `BYOS_AVAX_STAGING_AUTO_PROMOTION_ENABLED=true`.
