# Sigi

**Multi-Surface Truth & Verification Layer powered by 5 Bittensor Subnets** — built for the 2026 Bittensor Global Hackathon (Track 3: Build with Bittensor Subnets).

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

Sigi answers one question — *is this claim, image or link true?* — and answers it the same way on every
surface a person actually uses: in a chat, in the browser, and inside an AI assistant. One Core API
orchestrates five Bittensor subnets, turns their answers into a single **Verdict Card**, and keeps the
evidence behind it.

| Surface | What you do | Where it is |
| :--- | :--- | :--- |
| **Telegram Bot** | Forward a message or an image to `@SigiVerifyBot` in a DM, or reply to it in a group | [t.me/SigiVerifyBot](https://t.me/SigiVerifyBot) |
| **Chrome Extension (MV3)** | Right-click a selection, an image or a link → Verdict Card in the Side Panel | [GitHub Releases](https://github.com/maziazi-labs/sigi/releases) (`sigi-extension-v*.zip`) |
| **MCP Server** | `verify_claim`, `verify_image`, `grounded_research`, `private_verify` from Claude Desktop / Cursor | `npx -y @sigi/mcp` |
| **Web portal** | Installation hub and the measured benchmark table (`/how-it-works`) | [sigi-web.maziazi.workers.dev](https://sigi-web.maziazi.workers.dev/) |

---

## Table of contents

- [What it does](#what-it-does)
- [Architecture](#architecture)
- [The five subnets](#the-five-subnets)
- [Install](#install)
- [Empirical evidence](#empirical-evidence)
- [Comparison with published prices](#comparison-with-published-prices)
- [Security & abuse model](#security--abuse-model)
- [CI/CD & releases](#cicd--releases)
- [Repository layout](#repository-layout)
- [License](#license)

---

## What it does

Every surface sends the same request to the same Core API and renders the same **Verdict Card**:

```jsonc
// excerpt — the full card also carries request_id, cached, sources, headline and
// the per-signal latency and cost
{
  "verdict": { "status": "SAFE", "trust_score": 80, "confidence": 1, "reasons": [ … ] },
  "signals": [
    { "subnet": "SN34_BITMIND",  "status": "ok",      "risk_score": 0.1, "summary": "BitMind isAI=false confidence=0.10" },
    { "subnet": "SN22_DESEARCH", "status": "ok",      "risk_score": 0.2, "summary": "Desearch text: 1 source(s)" },
    { "subnet": "SN23_TRISHOOL", "status": "ok",      "risk_score": 0.2, "summary": "Trishool risk=0.20" },
    { "subnet": "SN4_TARGON",    "status": "skipped", "summary": "private mode only" },
    { "subnet": "SN64_CHUTES",   "status": "ok",                      "summary": "Chutes evidence_risk=0.20" }
  ],
  "telemetry": { "total_latency_ms": 6, "estimated_cost_usd": 0.001756 }
}
```

The `signals` array is the proof: it names **every subnet that was consulted**, its status, its risk
score and its latency, so a verdict can be audited instead of believed.

Three properties hold across all surfaces:

- **One contract.** Telegram, the extension and the MCP server speak the same `POST /v1/verify`
  contract to the same Core API. A fix in the orchestrator fixes all three surfaces at once.
- **Bounded spend.** Three API tiers (`public_demo`, `internal_bot`, `judge_or_byok`), a per-client
  hourly and daily quota, global daily caps per subnet, a circuit breaker per subnet and an emergency
  kill-switch (`SIGI_MAINTENANCE_MODE`) that stops upstream spend within one request.
- **Private mode.** *Mode Privat TEE* routes the request to a single Confidential Compute subnet
  (Targon, SN4), never writes a cache row and never stores the payload.

## Architecture

```
                    ┌──────────────────┐      ┌──────────────────────────────────────┐
                    │  @SigiVerifyBot  │      │  Chrome Extension (MV3)              │
                    │  grammY          │      │  context menu → Side Panel           │
                    └────────┬─────────┘      └───────────────┬──────────────────────┘
                             │                                │
                    ┌────────┴─────────┐      ┌───────────────┴──────────┐
                    │  MCP Server      │      │  Claude Desktop / Cursor  │
                    │  @sigi/mcp       │      │  (stdio or POST /mcp)    │
                    │  stdio + remote  │      └───────────────┬──────────┘
                    └────────┬─────────┘                      │
                             └───────────────┬──────────────────┘
                                             │  POST /v1/verify  ·  X-API-Key  ·  X-Caller-Id
                                 ┌───────────▼────────────────────────────┐
                                 │        Core API  (Hono + SQLite WAL)  │
                                 │  auth · tiers · quota · cache        │
                                 │  consensus · circuit breaker · cost  │
                                 │  POST /mcp (Remote MCP) · /health    │
                                 └───────────┬────────────────────────────┘
                                             │
              ┌───────────────┬───────────────┼───────────────┬───────────────┐
              ▼               ▼               ▼               ▼               ▼
        SN34 BitMind    SN22 Desearch   SN23 Trishool    SN4 Targon     SN64 Chutes
        image forensics  web/X evidence  scam intent      confidential    evidence risk
                       SN22 · SN23 · SN64 → consensus → Verdict Card
```

- **`apps/core-api`** — the single source of truth. Hono on SQLite (WAL): three-tier auth, per-client
  quota, global per-subnet daily caps, verdict cache, deterministic consensus guardrails, cost
  accounting, the emergency kill-switch and the Remote MCP endpoint `/mcp`.
- **`packages/shared-types`** — the shared Zod v4 schemas (`VerifyRequest`, `VerdictCard`, `ErrorCode`,
  `McpToolSchemas`). All three surfaces validate against the same types.
- **`apps/telegram-bot`** — grammY bot: DM forward, group replies, opt-in Auto-Guard, the verdict card
  and its cached replay.
- **`apps/chrome-extension`** — Manifest V3: context-menu fact-check, Side Panel verdict card, BYOK key
  in `chrome.storage.local`, *Mode Privat TEE* toggle with a zero-storage guarantee.
- **`apps/mcp-server`** — `@sigi/mcp`, Model Context Protocol v2, over stdio (`npx`) and over the Core
  API's `POST /mcp`.
- **`apps/web`** — the Astro installation hub on Cloudflare Workers.
- **`benchmarks/`** — the runner that measures Sigi instead of asserting numbers about it.

## The five subnets

| Subnet | Role | Used for |
| :--- | :--- | :--- |
| **BitMind (SN34)** | Image manipulation & synthetic media forensics | image claims |
| **Desearch (SN22)** | Real-time X and web evidence retrieval | every claim |
| **Trishool (SN23)** | Social engineering, phishing & scam intent detection | every claim |
| **Targon (SN4)** | Isolated Confidential Compute (TEE) | *Mode Privat TEE* only |
| **Chutes (SN64)** | Evidence risk evaluation & Verdict Card synthesis | every claim |

The orchestrator decides which subnet is asked what, in which order, and how their answers become one
verdict. The cost of that decision is measured, not guessed — see the tables below.

## Install

> **Publication status.** The products are published by `.github/workflows/release-products.yml` on every
> published GitHub Release: the extension ZIP is attached to the release and `@sigi/mcp` is pushed to
> npm. While the npm scope and token are still being provisioned, run the MCP server from a clone
> instead — `pnpm install && pnpm build && node apps/mcp-server/dist/index.js` — and load the extension
> from `apps/chrome-extension/dist` after the same build (it targets `https://api.sigi.app` by
> default; `VITE_SIGI_CORE_API_URL` overrides it at build time). The current state of both is audited
> in [`docs/pre-submission-audit.md`](docs/pre-submission-audit.md).

### 1 — Telegram Bot

1. Open [t.me/SigiVerifyBot](https://t.me/SigiVerifyBot) and press **Start**.
2. **Direct message:** forward any text, a claim or a photo of a claim to the bot.
3. **Group:** reply to a message with `@SigiVerifyBot` — the bot answers in place with the Verdict Card. The
   bot commands are `/start`, `/verify`, `/quota` and `/autoguard` (Auto-Guard is for group admins and
   can be switched on with `/autoguard on`).
4. The card names every subnet that was consulted, the trust score, the reasons and the cost.

### 2 — Chrome Extension (MV3)

1. Open the [releases page](https://github.com/maziazi-labs/sigi/releases) and download
   `sigi-extension-v*.zip`.
2. Unzip it into a folder.
3. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and pick that folder.
4. Select text, an image or a link → right-click → **Sigi**: the Side Panel shows the Verdict Card.
5. Turn on **Mode Privat TEE** to route the verification through Targon (SN4) alone — the text is
   neither cached nor stored.

### 3 — MCP Server (`@sigi/mcp`)

```bash
# stdio transport (Claude Desktop / Cursor)
npx -y @sigi/mcp
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "sigi": {
      "command": "npx",
      "args": ["-y", "@sigi/mcp"]
    }
  }
}
```

The server exposes four tools — `verify_claim`, `verify_image`, `grounded_research` and `private_verify`
— and the same four over the Core API's Remote MCP endpoint `POST /mcp`. It reads two environment
variables: `SIGI_CORE_API_URL` (the Core API origin, default `http://localhost:8787`) and
`SIGI_API_KEY` (optional — without it the server falls back to the IP-rate-limited `public_demo`
key).

## Empirical evidence

Nothing below is a marketing number; every figure was produced by a command in this repository.

### Latency and cost — measured run of 2026-12-14

81 requests against a real Core API over HTTP, every verdict, latency and cost figure read back out of
the response body. Full output: [`benchmarks/RESULTS.md`](benchmarks/RESULTS.md).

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

**What this run does and does not cover.** No Sigi deployment with live subnet credentials exists yet,
so this run pointed the five adapters at local stubs that speak the same HTTP contracts as the real
subnets. The latencies above therefore measure Sigi itself — HTTP handling, orchestration, consensus,
the SQLite cache and the cost accounting — and **not** the round-trip time of the five Bittensor
subnets. The call pattern and the cost per 1,000 verifications are unaffected by that substitution,
because they are decided by the orchestrator, not by the upstream.

### Cross-product dry-run — 2026-12-14

The four surfaces were driven against a **running** Core API (the deployment image built from `main`),
with a counting stub upstream, so that the upstream spend of each surface could be proven. Checklist,
raw evidence and the honest scope statement: [`docs/e2e-dry-run.md`](docs/e2e-dry-run.md).

| Surface | Result | Upstream calls proven by the counter |
| :--- | :--- | :--- |
| Telegram Bot — text / image / replay | **PASS** — card with all five signals; replay `cached: true` in **23.6 ms** | 287→290, 293→296, 296→296 (replay spends nothing) |
| Chrome Extension — right-click text / image | **PASS** — SAFE 80/100 and SAFE 86/100 | 314→317, 317→320 |
| Chrome Extension — Mode Privat TEE | **PASS** — only Targon ran, storage empty | 320→321 (+1) |
| MCP Server — 4 tools, stdio and `POST /mcp` | **PASS** | +3 / +4 / +3 / +1 |
| Web portal — hub, install buttons, benchmark table | **PASS** | — |

| SLO | Budget | Measured (dry-run) | Verdict |
| :--- | ---: | ---: | :--- |
| Text / URL p95 | ≤ 10 s | 7.570 ms | **PASS** |
| Image p95 | ≤ 14 s | 8.978 ms | **PASS** |
| Cache hit | < 150 ms | 2.007 ms (23.6 ms end-to-end via the Bot) | **PASS** |
| Per-IP hourly quota | 10 requests | request #11 → `429 QUOTA_EXCEEDED` | **PASS** |
| Global daily cap | per subnet | `429 GLOBAL_DAILY_CAP_REACHED`, upstream counter unmoved | **PASS** |
| Circuit breaker | 3 consecutive failures | `SN22_DESEARCH: open`, next request spends no SN22 call | **PASS** |

### Kill-switch and live-pentest drills — 2026-12-14

The security drill of issue #26 ran the same deployment artifact: `SIGI_MAINTENANCE_MODE=true` stopped
every upstream call in **1.15 s** while `/health` kept answering `200`; a rotated-away key, a 429 on
the 11th request, the TLS surface, the container binding and the secret scan of the whole history were
all executed and recorded. The drill record is the comment thread on
[issue #26](https://github.com/maziazi-labs/sigi/issues/26), the two defects it found are fixed in
`SECURITY.md` and the Core API, and the release-side state is audited in
[`docs/pre-submission-audit.md`](docs/pre-submission-audit.md).

## Comparison with published prices

Sigi charges per verification across several subnets, so the comparable unit is the price of one
verified claim.

| Vendor | Plan / product | Published price | Metering |
| :--- | :--- | :--- | :--- |
| Reality Defender | RealAPI — Business | $399/month, 1,000 scans/month; $319/month with annual billing | per scan |
| Reality Defender | RealAPI — Free | $0/month, 50 scans/month, images only | per scan |
| Reality Defender | RealAPI — Enterprise | Contact sales, custom scan volume | per scan |
| Hive (ex-Hive AI) | Visual Moderation | $3.00 / 1,000 requests | per request, video billed on frames |
| Hive (ex-Hive AI) | Text Moderation | $0.50 / 1,000 requests | per request |
| Hive (ex-Hive AI) | AI Image + Deepfake Classifier | Contact sales, **no published price** | — |

Sources: Reality Defender API pricing, <https://www.realitydefender.com/product/realapi> (retrieved
2026-12-14). Hive pricing, <https://deploy.com/pricing> — Hive AI rebranded to Deploy, and
`thehive.ai/pricing` redirects there (retrieved 2026-12-14). Hive's archived per-minute figures are in
the Wayback Machine: Audio Moderation $0.03/Minute and OCR Moderation (Video) $0.13/Minute at
<https://web.archive.org/web/20250812031559/https://thehive.ai/pricing>, and Visual Moderation
$3.00/1,000 Requests plus Text Moderation $0.50/1,000 Requests at
<https://web.archive.org/web/20260211160526/https://thehive.ai/pricing>.

Derived from the two tables above:

- Reality Defender's Business plan works out to **$0.399 per scan** at full utilisation. A Sigi text
  verification costs $0.00182 and a Sigi image verification $0.00382, roughly **219× and 104× cheaper**
  respectively.
- Hive's Visual Moderation is **$0.003 per request**, which is the same order of magnitude as a Sigi
  image verification ($0.00382) and about 1.6× more than a Sigi text verification ($0.00182). Hive
  meters visual moderation per frame, so a video request is not one request.
- A like-for-like comparison against Hive's deepfake detector is **not possible from public data**:
  that product line is "Contact sales" with no published price, and `hive.ai` no longer resolves to a
  website.

## Security & abuse model

The three tiers, the quotas, the circuit breaker, the kill-switch, the response hardening and the known
limitations are documented in [`SECURITY.md`](SECURITY.md). The short version:

- every response carries the baseline security headers (CSP, HSTS, `nosniff`, frame denial);
- `public_demo` is keyed by client IP (10/hour, 30/day), `internal_bot` by caller id (10/hour,
  30/day), and `judge_or_byok` by client IP (60/hour, 300/day) for bring-your-own-key traffic;
- a key listed in `JUDGE_BYOK_API_KEYS` is an operator-issued secret and keeps an identity-bound
  bucket (60/hour, 300/day), so it shares one quota across IP addresses;
- the global daily caps of the metered subnets (BitMind 25, Desearch 200, Chutes 300, Targon 50 per
  day) bound the worst case of the whole system;
- `SIGI_MAINTENANCE_MODE=true` answers `503` on every route except `/health` and stops the upstream
  spend within one request;
- **decision (issue #84):** the `judge_or_byok` bucket follows the client IP for bring-your-own-key
  traffic, so rotating the key does not mint a fresh quota bucket — the new key spends from the same
  per-IP bucket. Rotating a shared key still demotes it instead of revoking it.

## CI/CD & releases

Sigi reuses the organization workflows from `maziazi-labs/ci-templates@v1.5.0`:

| Workflow | Trigger | Target |
| :--- | :--- | :--- |
| `.github/workflows/pipeline.yml` | Push / PR to `main` | Secret scan (gitleaks), semantic PR title check, path-filtered workspace CI (`typecheck`, `test`, `build`, `pnpm audit --prod --audit-level=high`), the MV3 and web Playwright suites, the **live smoke test** of the deployed surfaces, the Cloudflare Workers deploy of `apps/web`, the `ci gate` and `release-please` |
| `.github/workflows/release-products.yml` | Published GitHub Release (or manual dispatch with a tag) | Publishes `ghcr.io/maziazi-labs/sigi` (Core API & Telegram Bot), attaches `sigi-extension-v*.zip` to the GitHub Release, and publishes `@sigi/mcp` to npm when `NPM_TOKEN` is set |

## Repository layout

```
packages/shared-types/   shared Zod v4 schemas (VerifyRequest, VerdictCard, ErrorCode, McpToolSchemas)
apps/core-api/           Hono Core API — 5-subnet orchestrator, SQLite WAL cache & rate limiter,
                         deterministic consensus guardrails, Remote MCP /mcp
apps/telegram-bot/       grammY Telegram Bot — DM forward, group replies, opt-in Auto-Guard
apps/chrome-extension/   Manifest V3 — right-click fact-check, Side Panel, Mode Privat TEE
apps/mcp-server/         @sigi/mcp — Model Context Protocol v2 (stdio + remote)
apps/web/                Astro installation hub on Cloudflare Workers
benchmarks/              latency & unit-cost runner, with the measured run in benchmarks/RESULTS.md
docs/                    e2e-dry-run.md, pre-submission-audit.md, demo-video-rundown.md, pitch-deck.md
```

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) and [SECURITY.md](SECURITY.md).
