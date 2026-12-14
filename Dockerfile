FROM node:26-slim AS builder
WORKDIR /app
# `node:26-slim` no longer ships corepack, so pnpm is installed from npm
# directly instead of through `corepack prepare`.
RUN npm install -g pnpm@10.19.0

COPY package.json pnpm-workspace.yaml tsconfig.base.json pnpm-lock.yaml ./
COPY packages/shared-types/package.json packages/shared-types/
COPY apps/core-api/package.json apps/core-api/
COPY apps/telegram-bot/package.json apps/telegram-bot/
# The lockfile covers every workspace project, so their manifests have to be
# present for the frozen install below to see the workspace it was locked for.
COPY apps/web/package.json apps/web/
COPY apps/chrome-extension/package.json apps/chrome-extension/
COPY apps/mcp-server/package.json apps/mcp-server/
COPY benchmarks/package.json benchmarks/

# The lockfile is installed frozen, so the image resolves exactly the versions
# the repository is verified against, and the build also works on CI, where
# pnpm refuses an unlocked install.
RUN pnpm install --frozen-lockfile \
  --filter @sigi/shared-types --filter @sigi/core-api --filter @sigi/telegram-bot

# Only the sources and the tsconfig are copied: a whole-directory copy would
# also copy the host `node_modules` and `dist`, and the host symlinks of
# `node_modules` are broken inside the image, which made `tsc` fail with
# "Cannot find module 'hono'".
COPY packages/shared-types/src packages/shared-types/src
COPY packages/shared-types/tsconfig.json packages/shared-types/tsconfig.json
COPY apps/core-api/src apps/core-api/src
COPY apps/core-api/tsconfig.json apps/core-api/tsconfig.json
COPY apps/telegram-bot/src apps/telegram-bot/src
COPY apps/telegram-bot/tsconfig.json apps/telegram-bot/tsconfig.json

RUN pnpm --filter @sigi/shared-types build \
 && pnpm --filter @sigi/core-api build \
 && pnpm --filter @sigi/telegram-bot build

FROM node:26-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8787
COPY --from=builder --chown=node:node /app ./
RUN mkdir -p /data && chown -R node:node /data
USER node
EXPOSE 8787
# The slim image has no `curl`, so the probe reuses the Node runtime that
# already serves the API. `/health` is public (SPEC 9.1), so no credential is
# needed here; a failing probe marks the container unhealthy for the
# orchestrator and for `depends_on: condition: service_healthy`.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/core-api/dist/server.js"]
