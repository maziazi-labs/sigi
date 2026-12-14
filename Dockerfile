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

# A second install of the same lockfile without the dev dependencies: the
# runner only needs the production dependencies of the three packages.
FROM node:26-slim AS prod-deps
WORKDIR /app
RUN npm install -g pnpm@10.19.0

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/shared-types/package.json packages/shared-types/
COPY apps/core-api/package.json apps/core-api/
COPY apps/telegram-bot/package.json apps/telegram-bot/
COPY apps/web/package.json apps/web/
COPY apps/chrome-extension/package.json apps/chrome-extension/
COPY apps/mcp-server/package.json apps/mcp-server/
COPY benchmarks/package.json benchmarks/

RUN pnpm install --frozen-lockfile --prod \
  --filter @sigi/shared-types --filter @sigi/core-api --filter @sigi/telegram-bot

FROM node:26-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8787
# The production dependencies of the workspace, the compiled output of the
# three packages and nothing else: no dev dependency and no test file ends up
# in the published image.
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=prod-deps --chown=node:node /app/packages/shared-types/node_modules ./packages/shared-types/node_modules
COPY --from=prod-deps --chown=node:node /app/apps/core-api/node_modules ./apps/core-api/node_modules
COPY --from=prod-deps --chown=node:node /app/apps/telegram-bot/node_modules ./apps/telegram-bot/node_modules
COPY --from=builder --chown=node:node /app/packages/shared-types/package.json /app/packages/shared-types/tsconfig.json ./packages/shared-types/
COPY --from=builder --chown=node:node /app/packages/shared-types/dist ./packages/shared-types/dist
COPY --from=builder --chown=node:node /app/apps/core-api/package.json /app/apps/core-api/tsconfig.json ./apps/core-api/
COPY --from=builder --chown=node:node /app/apps/core-api/dist ./apps/core-api/dist
COPY --from=builder --chown=node:node /app/apps/telegram-bot/package.json /app/apps/telegram-bot/tsconfig.json ./apps/telegram-bot/
COPY --from=builder --chown=node:node /app/apps/telegram-bot/dist ./apps/telegram-bot/dist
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
