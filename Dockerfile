# Arth Intelligence: one image with engine + dashboard (open edition).
#
#   docker build .                 the core edition (the only stage set here);
#   docker build --target core .   the same image, named explicitly.

# --- Shared toolchain ---
FROM node:25-alpine AS base
RUN corepack enable && corepack prepare pnpm@10.30.2 --activate
WORKDIR /app

# --- Builder: CORE edition ---
FROM base AS builder-core

COPY . .

# The open edition has no enterprise code; this guard keeps it that way.
RUN for p in ee packages/dashboard/.ee "packages/dashboard/app/(ee)"; do \
      if [ -e "$p" ]; then echo "builder-core: $p must be absent" >&2; exit 1; fi; \
    done

RUN pnpm install --frozen-lockfile

RUN pnpm --filter @arth/shared build
RUN pnpm --filter @arth/engine build
RUN pnpm --filter @arth/dashboard build

# Strip source maps HERE, in the builder stage: deleting them in the runtime stage
# only whites them out, and the COPY --from layer would still carry them.
# (No -prune: busybox -delete implies -depth, which disables -prune.)
# .next/cache is build-time only; never ship it.
RUN find packages -name '*.map' ! -type d ! -path '*/node_modules/*' -print -delete
RUN rm -rf packages/dashboard/.next/cache

# --- Runtime ---
FROM node:25-alpine AS runtime-base

# `zip` is invoked by /api/admin/export to bundle diagnostic JSON files.
# Without it, exports fail with `/bin/sh: zip: not found` (exit 127).
RUN apk add --no-cache zip

RUN corepack enable && corepack prepare pnpm@10.30.2 --activate

WORKDIR /app

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.json ./
COPY packages/engine/package.json packages/engine/
COPY packages/dashboard/package.json packages/dashboard/
COPY packages/shared/package.json packages/shared/

# Copy entrypoint
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

# In-container bind: 0.0.0.0 is required so Docker's port forward (and the
# arth_shared network) can reach the engine. This is NOT a host/LAN exposure on
# its own: the shipped compose files publish these ports on 127.0.0.1 only.
# Outside Docker the engine defaults to 127.0.0.1 (packages/engine/src/server.ts).
ENV ENGINE_HOST=0.0.0.0
# Tells the engine its 0.0.0.0 bind is the expected in-container one, so it does
# not print the host-exposure warning (explicit, no /.dockerenv sniffing).
ENV ARTH_IN_CONTAINER=1

# Expose ports: engine (4319) + dashboard (3000)
EXPOSE 4319 3000

# Health check against engine. 127.0.0.1, not localhost: the engine binds IPv4
# 0.0.0.0 here, and musl may resolve localhost to ::1 first.
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4319/api/health || exit 1

ENTRYPOINT ["/app/docker-entrypoint.sh"]

# --- Core edition image (arthai/intelligence) ---
FROM runtime-base AS core

# Install all deps (drizzle-kit needed for migrations at startup)
RUN pnpm install --frozen-lockfile

# Copy built artifacts + source files needed for drizzle-kit push at startup
COPY --from=builder-core /app/packages/engine/dist/ packages/engine/dist/
COPY --from=builder-core /app/packages/engine/drizzle/ packages/engine/drizzle/
COPY --from=builder-core /app/packages/engine/drizzle.config.ts packages/engine/drizzle.config.ts
COPY --from=builder-core /app/packages/engine/src/state/schema.ts packages/engine/src/state/schema.ts
COPY --from=builder-core /app/packages/engine/tsconfig.json packages/engine/tsconfig.json
COPY --from=builder-core /app/packages/dashboard/.next/ packages/dashboard/.next/
COPY --from=builder-core /app/packages/shared/dist/ packages/shared/dist/

# Guards: no source maps or .next/cache reached this stage (never delete them
# here — a delete in a later layer leaves them in the COPY layer), and no ee
# directory exists, so the entrypoint selects the core engine.
RUN [ -d packages ] || { echo "guard: packages/ missing" >&2; exit 1; }; \
    if [ -e /app/ee ]; then echo "guard: /app/ee present in the core image" >&2; exit 1; fi; \
    if [ -e packages/dashboard/.next/cache ]; then echo ".next/cache reached the production stage" >&2; exit 1; fi; \
    if find packages -name '*.map' ! -path '*/node_modules/*' | grep -q .; then \
      echo "source maps reached the production stage; strip them in the builder" >&2; exit 1; \
    fi
