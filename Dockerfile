FROM node:26-slim AS builder
WORKDIR /app
# `node:26-slim` no longer ships corepack, so pnpm is installed from npm
# directly instead of through `corepack prepare`.
RUN npm install -g pnpm@10.19.0

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY apps/core-api/package.json apps/core-api/
COPY apps/telegram-bot/package.json apps/telegram-bot/

RUN pnpm install --filter @sigi/shared-types --filter @sigi/core-api --filter @sigi/telegram-bot

COPY packages/shared-types packages/shared-types
COPY apps/core-api apps/core-api
COPY apps/telegram-bot apps/telegram-bot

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
