# Cross-Product E2E Dry-Run (issue #23)

Date of the run: 2026-12-14 · Commit under test: `78e8830` (`origin/main`) · Result: **PASS with four
gaps recorded below**.

This document is the signed-off dry-run checklist for the four product surfaces (Telegram Bot, Chrome
Extension, MCP Server, Web Portal) and for the P95 SLOs and the Demo Quota Guard. It records what was
really executed, how, and where the result is **not** a live end-to-end run.

---

## 1. What was really live — and what was not

There is no public Core API hostname in this repository yet (`api.sigi.app` does not resolve), and no
Telegram bot token is available in the CI environment. The dry-run therefore ran the **deployment
artifact** of the Core API locally and replaced only the two edges that need external accounts.

| Part | Real? | How it was produced |
| :--- | :--- | :--- |
| Core API | **Live** | The production `Dockerfile` was built from `origin/main` (`78e8830`) into the image `sigi-live:main` and run as the container `sigi-drill-core`, bound to `127.0.0.1:8788`, with a fresh SQLite volume. This is the same artifact the VPS deploys. |
| Telegram Bot | **Live (code)** | `apps/telegram-bot/src/bot.ts` compiled with `pnpm --filter @sigi/telegram-bot build` and driven through the real `bot.handleUpdate(...)` entry point. |
| Chrome Extension | **Live (bundle)** | `pnpm --filter @sigi/chrome-extension build` with `VITE_SIGI_CORE_API_URL` pointing at the live Core API; the real MV3 bundle was loaded into Chromium and driven through the real `chrome.contextMenus.onClicked` path. |
| MCP Server | **Live (both transports)** | The official `@modelcontextprotocol/client` v2.5.0 spoke JSON-RPC over stdio to the built `apps/mcp-server/dist/index.js`, and the same four tools were called over `POST /mcp` against the live Core API. |
| Web Portal | **Live (public)** | The deployed site `https://sigi-web.maziazi.workers.dev/` was probed over the public internet. |
| The five Bittensor subnets | **Stub** | No subnet credentials exist in this environment. A local stub answered the real HTTP contracts of SN34 (BitMind), SN22 (Desearch), SN23 (Trishool), SN4 (Targon) and SN64 (Chutes), and **counted every call** so that the upstream spend of each surface could be proven. The subnet round-trip time is therefore **not** included in the measured latencies. |
| Telegram transport | **Stub** | No bot token exists, so a grammY transformer answers the Bot API locally (`getMe`, `sendMessage`, `editMessageText`, `getChatMember`, `getFile`). **Nothing was sent to `api.telegram.org`.** |

Everything the Core API does — authentication, tiering, quota, cache, circuit breaker, the private-mode
path and the upstream routing — was exercised against the real running service.

---

## 2. Surface checklist

### 2.1 Telegram Bot

| Step | Result | Evidence |
| :--- | :--- | :--- |
| Forward a recycled scam text → Verdict Card | **PASS** — HTTP 200, `cached:false`, card shows SN34 (skipped, image forensics N/A), SN22, SN23, SN64 and SN4 (skipped, private mode only) | upstream counter **287 → 290** (+3) |
| Forward an image → Verdict Card | **PASS** — HTTP 200, card shows `SN34_BITMIND — ok, risk 0.10 — BitMind isAI=false`, SN22 ok, SN23 skipped (no caption), SN64 ok | upstream counter **293 → 296** (+3), log line `/bitmind/detect-image` |
| Repeat the same text → cache hit | **PASS** — `"cached": true`, wall clock **23.6 ms** (< 150 ms SLO) | upstream counter **296 → 296** (zero subnet calls) |

### 2.2 Chrome Extension

| Step | Result | Evidence |
| :--- | :--- | :--- |
| Right-click a text selection → Side Panel Verdict Card | **PASS** — SAFE 80/100 with four subnet signals | upstream counter **314 → 317** (+3: `/desearch/search`, `/trishool/v1/guard`, `/chutes/v1/chat/completions`) |
| Right-click an image → Verdict Card | **PASS** — SAFE 86/100, `SN34_BITMIND — ok, risk 0.10` | upstream counter **317 → 320** (+3, incl. `/bitmind/detect-image`) |
| Toggle Mode Privat TEE → Targon (SN4) | **PASS** — the card carries the `PRIVATE TEE` tag and **only** Targon ran | upstream counter **320 → 321** (+1, `/targon/v1/chat/completions`) |
| Zero storage persistence | **PASS** — `chrome.storage.local` holds only the BYOK key, `chrome.storage.session` is `{}`; the SQLite copy of the live volume has **no** `verification_cache` row for the private request and no row containing the secret | `select count(*) … → 0` |
| Right-click in private mode | **PASS** — the payload is declined, nothing is staged | `session storage: {}` |
| Repository Playwright suite | **PASS** — `pnpm --filter @sigi/chrome-extension test:e2e` → `11 passed (17.7s)` | suite output |

### 2.3 MCP Server

| Step | Result | Evidence |
| :--- | :--- | :--- |
| stdio transport, handshake + `tools/list` | **PASS** — full handshake with the official MCP client | client output |
| `verify_claim` | **PASS** — verdict card, trust 80/100, five subnet signals | upstream +3 |
| `verify_image` | **PASS** — trust 85/100 | upstream +4 |
| `grounded_research` | **PASS** — trust 80/100 | upstream +3 |
| `private_verify` | **PASS** — trust 80/100, Targon only | upstream +1 |
| Remote transport `POST /mcp` | **PASS** — all four tools answered `200 text/event-stream`; `401` without a key; `400` when `X-Caller-Id` is missing for `internal_bot` | curl output |
| `npx -y @sigi/mcp` | **FAIL** — the package is **not published to npm** (registry `404 {"error":"Not found"}`); the identical bin target of the built package was executed instead | registry response |

### 2.4 Web Portal

| Step | Result | Evidence |
| :--- | :--- | :--- |
| Portal reachable | **PASS** — `HTTP/2 200` from `https://sigi-web.maziazi.workers.dev/` | curl |
| Install button 1 — Telegram Bot | **PASS** — `https://t.me/SigiVerifyBot` → `200` (re-checked on 2026-12-15, after the button was moved off the unrelated `t.me/SigiBot`) | curl |
| Install button 2 — Chrome Extension | **PARTIAL** — the button and `/releases` answer `200`, but **no release carries a `sigi-extension-v*.zip`** | `gh release download --pattern "*.zip"` → `no assets to download` (exit 1) |
| Install button 3 — MCP Server | **PARTIAL** — the button shows `npx -y @sigi/mcp`, but the package is **not on npm** | registry `404` |
| Phase 4 benchmark table | **PASS** — `/how-it-works` matches `benchmarks/RESULTS.md` on every number | diff of the published table |
| Custom 404 page | **PASS** — unknown path → real `404` with the custom page | curl |

---

## 3. P95 SLOs

50 requests, every one answered `HTTP 200` with `cached:false`; nearest-rank p95, the same method as
`benchmarks/RESULTS.md`.

| Series | n | p50 | **p95** | SLO | Verdict |
| :--- | ---: | ---: | ---: | ---: | :--- |
| text | 20 | 4.448 ms | **7.570 ms** | ≤ 10 000 ms | **PASS** |
| url | 20 | 4.873 ms | **8.171 ms** | ≤ 10 000 ms | **PASS** |
| image | 10 | 4.593 ms | **8.978 ms** | ≤ 14 000 ms | **PASS** |
| cache hit | 1 | — | **2.007 ms** | < 150 ms | **PASS** |

> The margins are meaningless here: the subnets were a local stub, so the real subnet round-trip is
> missing from every measurement. The numbers prove that the **Core API path** (auth, tier, cache,
> routing) is far inside the budget; they do not prove the production latency.

## 4. Demo Quota Guard

| Check | Result | Evidence |
| :--- | :--- | :--- |
| Per-IP hourly limit | **PASS** — requests 1–10 → `200`, request **#11 → `429`** `{"error":{"code":"QUOTA_EXCEEDED"}}` | raw response |
| Global daily cap | **PASS** — `429 GLOBAL_DAILY_CAP_REACHED` for `SN22_DESEARCH`, and the upstream counter did **not** move (279 → 279) | raw response |
| Circuit breaker | **PASS** — after exactly three consecutive `500` from SN22, `/health` reports `"SN22_DESEARCH":"open"` and the fourth request spends **no** SN22 call (counter +1, only Trishool) | `/health` output |

---

## 5. Gaps found by the dry-run

| # | Finding | Where it is tracked |
| :--- | :--- | :--- |
| 1 | **`@sigi/mcp` is not published to npm**, although the web portal tells the visitor to run `npx -y @sigi/mcp`. The install button is a dead end today. | issue #14 (release readiness) |
| 2 | **No GitHub Release carries the Chrome Extension ZIP.** `release-products.yml` only ever ran for `v0.1.0`, and in that run the upload fell into the `gh release create` fallback while the run failed on an unrelated pinned `docker/login-action` SHA. The `v0.2.0` / `v0.3.0` tags never triggered the workflow. | issue #14 (release readiness) |
| 3 | **A daily cap of `0` is silently ignored.** `loadDailyCaps()` in `apps/core-api/src/security/rateLimit.ts` requires `parsed > 0`, so `BITMIND_DAILY_CAP=0` does **not** mean "no BitMind spend" — it means "no limit". The drill only found this by accident. | issue #87 |
| 4 | **A failing image fetch answers `500 INTERNAL_ERROR`** instead of a typed error. When the SSRF-guarded `media_url` fetch is refused (`ERR MediaFetchError Upstream returned HTTP 403`), `toErrorResponse()` maps it to a generic 500 rather than a typed media/SSRF error. | issue #88 |
| 5 | The repository's Playwright suite **cannot** be pointed at a live Core API: `test/extension.e2e.spec.ts` mocks `**/v1/verify` with `context.route(...)` and hard-codes the verdict card, and `playwright.config.ts` has no base-URL knob. A live run needs a separate driver. | issue #86 |
| 6 | The `internal_bot` tier cannot be used by the MCP stdio transport or by the extension, because neither sends the required `X-Caller-Id: tg:<id>` header. | by design, documented |

---

## 6. The live smoke test in CI

The dry-run showed that a deployed surface can be probed for real, so the pipeline now does it on every
run (`.github/workflows/pipeline.yml`, job `smoke`):

- the **web hub** `https://sigi-web.maziazi.workers.dev/` is probed on every run and **fails the
  pipeline** when it does not answer `200`;
- the **Core API health check** is driven by the repository variable `SIGI_CORE_API_HEALTH_URL`. Set it
  to the production health URL (for example `https://api.sigi.app/health`) and the check becomes
  blocking as well. While the variable is empty the job reports a notice instead of failing, because
  the production hostname is not published yet.

## 7. How to reproduce

```bash
# 1. Build the deployment artifact from the current main
docker build -t sigi-live:main .

# 2. Run it on loopback with a fresh volume
docker run --rm -p 127.0.0.1:8788:8787 --env-file .env -v sigi-drill-data:/data sigi-live:main

# 3. Probe it
curl -sS http://127.0.0.1:8788/health
curl -sS -X POST http://127.0.0.1:8788/v1/verify \
  -H 'content-type: application/json' -H "X-API-Key: $PUBLIC_DEMO_API_KEY" \
  -d '{"request_id":"11111111-1111-4111-8111-111111111111","surface":"chrome_extension","content_type":"text","payload":{"text":"The Eiffel Tower was completed in 1889 in Paris."}}'
```

The full raw logs of the run (every command and its output) are kept with the issue #23 evidence
comment.
