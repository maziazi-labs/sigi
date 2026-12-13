# Sigi

**Multi-Surface Truth & Verification Layer powered by 5 Bittensor Subnets** — built for the 2026 Bittensor Global Hackathon (Track 3: Build with Bittensor Subnets).

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

## Overview

Sigi verifies images, text claims, and URLs across three user surfaces backed by a single TypeScript Core API (`apps/core-api`) and five active Bittensor subnets:

| Subnet | Role |
| :--- | :--- |
| **BitMind (SN34)** | Image manipulation & synthetic media forensics |
| **Desearch (SN22)** | Real-time X and web evidence retrieval |
| **Trishool (SN23)** | Social engineering, phishing & scam intent detection (with local regex fallback) |
| **Targon (SN4)** | Isolated Confidential Compute (TEE) for Private Mode text verification |
| **Chutes (SN64)** | Evidence risk evaluation & structured Verdict Card synthesis |

## Monorepo Structure

- `packages/shared-types/` — Shared Zod v4 schemas (`VerifyRequest`, `VerdictCard`, `ErrorCode`, `McpToolSchemas`)
- `apps/core-api/` — Unified Hono Core API (5-subnet orchestrator, SQLite WAL cache & rate limiter, deterministic consensus guardrails, Remote MCP `/mcp`)
- `apps/telegram-bot/` — Telegram Bot (`grammY`) for DM forward, group `@SigiBot` replies, and opt-in Auto-Guard
- `apps/chrome-extension/` — Manifest V3 Chrome Extension (Highlight Fact-Check, right-click image/link, Side Panel + Private Mode TEE toggle)
- `apps/mcp-server/` — `@sigi/mcp` Model Context Protocol v2 server (`stdio` via `npx`)
- `apps/web/` — Astro installation hub deployed to Cloudflare Workers Static Assets
- `benchmarks/` — Latency and unit-cost benchmark runner

## Quickstart

```bash
pnpm install
cp .env.example .env
pnpm typecheck
pnpm test
pnpm build
```

## CI/CD & Deployment Channels

Sigi reuses the organization workflows from `maziazi-labs/ci-templates@v1.5.0`:

| Workflow | Trigger | Target |
| :--- | :--- | :--- |
| `.github/workflows/pipeline.yml` | Push / PR to `main` | Secret scan, semantic PR title check, path-filtered workspace CI (`typecheck`, `test`, `build`), Cloudflare Workers Static Assets deploy for `apps/web` (`cd-frontend.yml`), `ci gate`, and `release-please` (`cd-versioning.yml` starting at `0.0.1`) |
| `.github/workflows/release-products.yml` | Git tag `v*` / manual dispatch | Publishes `ghcr.io/maziazi-labs/sigi` (Core API & Telegram Bot), attaches `sigi-extension-v*.zip` to GitHub Releases, and publishes `@sigi/mcp` to npm when `NPM_TOKEN` is set |

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) and [SECURITY.md](SECURITY.md).
