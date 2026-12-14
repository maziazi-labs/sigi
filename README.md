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
- `apps/telegram-bot/` — Telegram Bot (`grammY`) for DM forward, group `@SigiVerifyBot` replies, and opt-in Auto-Guard
- `apps/chrome-extension/` — Manifest V3 Chrome Extension (Highlight Fact-Check, right-click image/link, Side Panel + Private Mode TEE toggle)
- `apps/mcp-server/` — `@sigi/mcp` Model Context Protocol v2 server (`stdio` via `npx`)
- `apps/web/` — Astro installation hub deployed to Cloudflare Workers Static Assets
- `benchmarks/` — Latency and unit-cost benchmark runner, with the measured run in `benchmarks/RESULTS.md`

## Quickstart

```bash
pnpm install
cp .env.example .env
pnpm typecheck
pnpm test
pnpm build
```

## Phase 4 Benchmarks

`benchmarks/run-benchmark.ts` measures Sigi instead of asserting numbers about it. It drives a real Core API over HTTP, reads every verdict, latency and cost figure back out of the response body, and writes the run to [`benchmarks/RESULTS.md`](benchmarks/RESULTS.md).

```bash
# Reproducible run. Starts a local Core API and points its five subnet
# adapters at an in-process stub, so no credentials are needed.
pnpm --filter @sigi/benchmarks run run

# The same suite against a deployment that has the five subnets connected.
# The runner spreads the requests over three derived API keys and over
# distinct client addresses, because the public_demo tier allows 10 requests
# per hour per client IP and the judge_or_byok tier 60 per hour per key.
CORE_API_URL=https://your-deployment.example \
CORE_API_KEY=… \
pnpm --filter @sigi/benchmarks run run
```

The runner sends 50 text/URL claims, 15 unique images (inside the `BITMIND_DAILY_CAP=25` budget), 15 cache-hit replays and one Mode Privat TEE request, and reports p50/p95 latency, the verdict distribution, which subnets were called and what each call cost.

### Measured latency and cost

Run of **2026-12-14**, 81 requests, no failed request. Full output: [`benchmarks/RESULTS.md`](benchmarks/RESULTS.md).

| Suite | Samples | p50 (ms) | p95 (ms) | max (ms) | Cache hits |
| :--- | ---: | ---: | ---: | ---: | ---: |
| Text and URL claims | 50 | 1.7 | 3.8 | 23.9 | 0 |
| Unique images | 15 | 1.6 | 3.3 | 3.3 | 0 |
| Cache-hit replay | 15 | 0.5 | 0.7 | 0.7 | 15 |
| Mode Privat TEE | 1 | 1.4 | 1.4 | 1.4 | 0 |

| Path | Subnets called | Cost per 1,000 verifications |
| :--- | :--- | ---: |
| Text / URL claim | SN22 Desearch, SN23 Trishool, SN64 Chutes | $1.82 |
| Image | SN34 BitMind, SN22 Desearch, SN23 Trishool, SN64 Chutes | $3.82 |
| Cache hit | none | $0.00 |
| Mode Privat (TEE) | SN4 Targon | $1.50 |

The cost figures are the ones the API charged during the run, projected per 1,000 calls, using the per-call prices in `.env.example`: Desearch $0.001, Trishool $0.0005, BitMind $0.002, Targon $0.0015, and Chutes $0.0005 per 1,000 tokens. The Chutes term assumes a 640-token verdict synthesis per call, so it is the only part of the total that moves with the length of the evidence.

**What this run does and does not cover.** No Sigi deployment with live subnet credentials exists yet, so this run pointed the five adapters at local stubs that speak the same HTTP contracts as the real subnets. The latencies above therefore measure Sigi itself — HTTP handling, orchestration, consensus, the SQLite cache and the cost accounting — and **not** the round-trip time of the five Bittensor subnets. The call pattern and the cost per 1,000 verifications are unaffected by that substitution, because they are decided by the orchestrator, not by the upstream. Point `CORE_API_URL` at a live deployment and re-run to add the upstream round trips.

### Comparison with published Web2 prices

Sigi charges per verification across several subnets, so the comparable unit is the price of one verified claim.

| Vendor | Plan / product | Published price | Metering |
| :--- | :--- | :--- | :--- |
| Reality Defender | RealAPI — Business | $399/month, 1,000 scans/month; $319/month with annual billing | per scan |
| Reality Defender | RealAPI — Free | $0/month, 50 scans/month, images only | per scan |
| Reality Defender | RealAPI — Enterprise | Contact sales, custom scan volume | per scan |
| Hive (ex-Hive AI) | Visual Moderation | $3.00 / 1,000 requests | per request, video billed on frames |
| Hive (ex-Hive AI) | Text Moderation | $0.50 / 1,000 requests | per request |
| Hive (ex-Hive AI) | AI Image + Deepfake Classifier | Contact sales, **no published price** | — |

Sources: Reality Defender API pricing, <https://www.realitydefender.com/product/realapi> (retrieved 2026-12-14). Hive pricing, <https://deploy.com/pricing> — Hive AI rebranded to Deploy, and `thehive.ai/pricing` redirects there (retrieved 2026-12-14). Hive's archived per-minute figures are in the Wayback Machine: Audio Moderation $0.03/Minute and OCR Moderation (Video) $0.13/Minute at <https://web.archive.org/web/20250812031559/https://thehive.ai/pricing>, and Visual Moderation $3.00/1,000 Requests plus Text Moderation $0.50/1,000 Requests at <https://web.archive.org/web/20260211160526/https://thehive.ai/pricing>.

Derived from the two tables above:

- Reality Defender's Business plan works out to **$0.399 per scan** at full utilisation. A Sigi text verification costs $0.00182 and a Sigi image verification $0.00382, roughly **219× and 104× cheaper** respectively.
- Hive's Visual Moderation is **$0.003 per request**, which is the same order of magnitude as a Sigi image verification ($0.00382) and about 1.6× more than a Sigi text verification ($0.00182). Hive meters visual moderation per frame, so a video request is not one request.
- A like-for-like comparison against Hive's deepfake detector is **not possible from public data**: that product line is "Contact sales" with no published price, and `hive.ai` no longer resolves to a website.

## CI/CD & Deployment Channels

Sigi reuses the organization workflows from `maziazi-labs/ci-templates@v1.5.0`:

| Workflow | Trigger | Target |
| :--- | :--- | :--- |
| `.github/workflows/pipeline.yml` | Push / PR to `main` | Secret scan, semantic PR title check, path-filtered workspace CI (`typecheck`, `test`, `build`), Cloudflare Workers Static Assets deploy for `apps/web` (`cd-frontend.yml`), `ci gate`, and `release-please` (`cd-versioning.yml` starting at `0.0.1`) |
| `.github/workflows/release-products.yml` | Git tag `v*` / manual dispatch | Publishes `ghcr.io/maziazi-labs/sigi` (Core API & Telegram Bot), attaches `sigi-extension-v*.zip` to GitHub Releases, and publishes `@sigi/mcp` to npm when `NPM_TOKEN` is set |

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) and [SECURITY.md](SECURITY.md).
