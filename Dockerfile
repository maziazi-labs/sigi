FROM node:22-alpine AS builder
WORKDIR /app
# Native build toolchain for better-sqlite3 (node-gyp fallback when no prebuild matches).
RUN apk add --no-cache python3 make g++
RUN corepack enable && corepack prepare pnpm@10.19.0 --activate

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

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app ./
RUN mkdir -p /data
EXPOSE 8787
CMD ["node", "apps/core-api/dist/server.js"]
