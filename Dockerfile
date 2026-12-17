FROM node:22.23.4-trixie-slim AS workspace
WORKDIR /app
RUN corepack enable pnpm

# Copy workspace manifests first for layer caching
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/byos/package.json apps/byos/
COPY apps/baseline-subsolver/package.json apps/baseline-subsolver/
COPY apps/fynd-subsolver/package.json apps/fynd-subsolver/
COPY apps/binance-subsolver/package.json apps/binance-subsolver/
COPY apps/private-mm-subsolver/package.json apps/private-mm-subsolver/
COPY packages/common/package.json packages/common/
COPY packages/subsolver-core/package.json packages/subsolver-core/

FROM workspace AS build
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm --filter=!@byos/admin -r run build

FROM workspace AS runtime-dependencies
RUN pnpm install --prod --frozen-lockfile

FROM node:22.23.4-trixie-slim
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates wget \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

COPY --from=runtime-dependencies /app/ ./
COPY --from=build /app/apps/byos/dist apps/byos/dist/
COPY --from=build /app/apps/byos/drizzle apps/byos/drizzle/
COPY --from=build /app/apps/baseline-subsolver/dist apps/baseline-subsolver/dist/
COPY --from=build /app/apps/fynd-subsolver/dist apps/fynd-subsolver/dist/
COPY --from=build /app/apps/binance-subsolver/dist apps/binance-subsolver/dist/
COPY --from=build /app/apps/private-mm-subsolver/dist apps/private-mm-subsolver/dist/
COPY --from=build /app/packages/common/dist packages/common/dist/
COPY --from=build /app/packages/subsolver-core/dist packages/subsolver-core/dist/

# Port 9587 (admin) is intentionally omitted — it is internal to the Docker
# network and must never be published to the host (ADR-0016).
EXPOSE 9585 9586

# Health check baked into the image so it applies regardless of orchestrator
# (bare docker run, Kubernetes, ECS — not just the compose file).
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:9585/healthz || exit 1

CMD ["node", "apps/byos/dist/index.js"]
