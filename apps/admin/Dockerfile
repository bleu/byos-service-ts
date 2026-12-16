# Stage 1: Build
FROM node:22.23.4 AS builder
WORKDIR /app
RUN corepack enable pnpm

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY apps/admin/package.json apps/admin/
COPY packages/common/package.json packages/common/

# Install without --frozen-lockfile so pnpm fetches the correct
# platform-specific native bindings (e.g. tailwindcss-oxide for linux).
RUN pnpm install --filter=@byos/admin...

COPY apps/admin/ apps/admin/
COPY packages/common/ packages/common/

RUN pnpm --filter=@byos/common run build
# DATABASE_URL is required at build time only to satisfy the module-level
# check in db.ts during Next.js page analysis — no real connection is made.
RUN DATABASE_URL=postgres://placeholder:placeholder@localhost:5432/byos \
    pnpm --filter=@byos/admin run build

# Stage 2: Runtime (standalone output is self-contained)
FROM node:22.23.4-trixie-slim AS runner
WORKDIR /app
ENV NODE_ENV=production PORT=3000
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
    && rm -rf /var/lib/apt/lists/* /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

COPY --from=builder /app/apps/admin/.next/standalone ./
COPY --from=builder /app/apps/admin/.next/static apps/admin/.next/static/

EXPOSE 3000
CMD ["node", "apps/admin/server.js"]
