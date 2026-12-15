# GTM & Pitch Deck — Sigi

The slide outline for the HackQuest Track 3 submission (issue #15). Twelve slides — roughly 90 seconds
of narration per slide would be far too much, so aim for **5–6 minutes of speech in total** and let the
numbers speak.

Every number in this deck is measured and reproducible from this repository:
[`benchmarks/RESULTS.md`](../benchmarks/RESULTS.md), [`docs/e2e-dry-run.md`](e2e-dry-run.md),
[`docs/pre-submission-audit.md`](pre-submission-audit.md).

---

## Slide 1 — Title

**Sigi** — the multi-surface truth & verification layer for 5 Bittensor subnets.

*Subtitle:* One verdict, three surfaces, five subnets, one API.

*Footer:* `github.com/maziazi-labs/sigi` · [t.me/SigiVerifyBot](https://t.me/SigiVerifyBot) ·
[sigi-web.maziazi.workers.dev](https://sigi-web.maziazi.workers.dev/)

**Say:** "Everyone here knows what a subnet is. The question is what you build *on top* of five of
them, so that a normal person — not a researcher — benefits from the combination."

---

## Slide 2 — Problem

**A recycled claim costs money twice.**

- A scam claim ("claim your 500 USDT airdrop before 23:00") reaches a person who believes it.
- The same claim is now embedded in AI answers, where it looks like a verified fact.
- Checking it means a browser tab, a fact-checker and patience → nobody checks it.

**The verification market is expensive and coarse:**

- Reality Defender Business: **$399 / month for 1,000 scans** = **$0.399 per scan**
- Hive Visual Moderation: **$3.00 / 1,000 requests** = **$0.003 per request**, metered per frame
- Deepfake detection at Hive: **"contact sales"** — no published price, no comparison possible

*Say:* "Verification today is a product for trust & safety teams with a budget, or not at all. Nobody
builds a consumer or an AI-assistant-native way to check a claim."

---

## Slide 3 — Solution

**Sigi asks five Bittensor subnets what they can prove, and answers with one card.**

```
claim ──▶ Core API ──┬──▶ SN34 BitMind   (image forensics)
                     ├──▶ SN22 Desearch  (web/X evidence)
                     ├──▶ SN23 Trishool  (scam intent)
                     ├──▶ SN4  Targon    (confidential compute, private mode)
                     └──▶ SN64 Chutes   (evidence risk + synthesis)
                                 │
                                 ▼
                        Verdict Card: status, trust score, reasons,
                        sources, per-subnet signals, latency, cost
```

**The card is auditable**: every row of `signals` names the subnet, its status, its risk score and
its latency. The reader does not have to trust a score — they can see who said what.

**Three surfaces, one contract:** Telegram, Chrome Side Panel, MCP (Claude Desktop / Cursor).

*Say:* "The five subnets are not five buttons. The value is the orchestration: which subnet is asked
what, in which order, and how the disagreement between them becomes one verdict a person can act on."

---

## Slide 4 — The five subnets, the five jobs

| Subnet | Job | When it runs |
| :--- | :--- | :--- |
| SN34 BitMind | image manipulation & synthetic-media forensics | image claims |
| SN22 Desearch | real-time web/X evidence retrieval | every claim |
| SN23 Trishool | social engineering & scam intent | every claim |
| SN4 Targon | isolated confidential compute (TEE) | Mode Privat TEE only |
| SN64 Chutes | evidence risk + verdict synthesis | every claim |

**Why the combination is the product:** the image forensics answer alone says "this picture is
manipulated"; the scam-intent answer alone says "this smells like phishing". Together with the
evidence retrieval and the synthesis, they answer *"is this claim true"* — and, for a private claim,
*"is this claim risky"* without ever leaving the confidential path.

---

## Slide 5 — How it runs (one contract, three surfaces)

- **`apps/core-api`** — Hono + SQLite (WAL): three-tier auth, per-client quota, global per-subnet
  daily caps, verdict cache, deterministic consensus guardrails, cost accounting, emergency
  kill-switch, Remote MCP `POST /mcp`.
- **`packages/shared-types`** — one Zod v4 schema set for all surfaces.
- **`apps/telegram-bot`** — grammY; DM forward, group replies, Auto-Guard, cached replay.
- **`apps/chrome-extension`** — MV3; context-menu fact-check, Side Panel, BYOK key, Private TEE.
- **`apps/mcp-server`** — `@sigi/mcp`, MCP v2 over stdio *and* over HTTP.

*Say:* "One fix in the orchestrator fixes Telegram, the browser and the assistant at the same time.
That is why the demo is three shots of the same verdict, not three products."

---

## Slide 6 — Product 1: Telegram (30 seconds to the first verdict)

- Forward a text, a claim or an image to [@SigiVerifyBot](https://t.me/SigiVerifyBot) → Verdict Card in a DM.
- Reply `@SigiVerifyBot` in a group → the card lands in place.
- Auto-Guard for group admins (`/autoguard on`).

*Say:* "The surface people already live in. No install, no account, no app."

---

## Slide 7 — Product 2: Chrome Extension (and the private path)

- Right-click a selection, an image or a link → Side Panel verdict card with sources.
- **Mode Privat TEE**: only SN4 Targon answers; nothing cached, nothing stored, and the extension
  refuses to stage a selection because that would mean storing it.

*Say:* "This is where the trust argument is won. A confidential path that is verifiable, not a
promise."

---

## Slide 8 — Product 3: MCP (the assistant-native surface)

- `npx -y @sigi/mcp` → four tools: `verify_claim`, `verify_image`, `grounded_research`,
  `private_verify`.
- Works over stdio (Claude Desktop, Cursor) and over the Core API's Remote MCP endpoint `POST /mcp`.

*Say:* "The assistant can check before it answers. That is the difference between an assistant that
cites a rumor and one that cites a subnet."

---

## Slide 9 — Measured evidence

| Metric | Measured | Budget |
| :--- | ---: | ---: |
| Text/URL p95 (Core API path) | 3.8 ms (benchmark run) / 7.6 ms (dry-run) | ≤ 10 s |
| Image p95 (Core API path) | 3.3 ms / 9.0 ms | ≤ 14 s |
| Cache hit replay | 0.7 ms (benchmark) / 23.6 ms end-to-end via the Bot | < 150 ms |
| Cost per verified text claim | **$0.00182** | — |
| Cost per verified image claim | **$0.00382** | — |
| Cost per 1,000 text verifications | **$1.82** | — |
| Kill-switch: upstream spend stopped | **1.15 s** | < 30 s |
| Quota guard | request #11 → `429 QUOTA_EXCEEDED` | — |
| Global daily cap | `429 GLOBAL_DAILY_CAP_REACHED`, 0 upstream calls | — |
| Circuit breaker | opens after 3 failures, next call spends nothing | — |
| Secret scan of the whole history | 137 commits, **0 leaks** | — |

*Say:* "Every number on this slide came out of a command in the repository. The drill evidence — the
kill-switch, the 429, the key rotation, the gitleaks run — is in the issue threads and in
`docs/`."

---

## Slide 10 — Competitive benchmark

| Vendor | Price per verified claim | What you get |
| :--- | ---: | :--- |
| **Sigi** (text) | **$0.00182** | 5-subnet verdict, 3 surfaces, evidence attached |
| **Sigi** (image) | **$0.00382** | + image forensics, private TEE option |
| Hive Visual Moderation | $0.003 | per frame; no deepfake price published |
| Reality Defender Business | $0.399 | enterprise scans, images only on the free tier |

**219× cheaper than Reality Defender per text verification, 104× per image** — and Sigi is a
consumer/assistant surface, not a moderation API.

*Say:* "The honest framing: we are not cheaper per image than a visual-moderation API. We are the only
one of the three that answers 'is this claim true', on the surfaces where claims are actually repeated."

---

## Slide 11 — Business model (freemium)

| Tier | Who | Quota | Unit economics |
| :--- | :--- | :--- | :--- |
| **Free — `public_demo`** | anyone, from the web portal and the Bot | 10 / hour, 30 / day per IP | capped by the global per-subnet daily caps (25 BitMind, 200 Desearch, 50 Targon, 300 Chutes per day) |
| **Pro — `judge_or_byok`** | bring your own subnet key, or a paid key | 60 / hour, 300 / day per client IP (per key for an operator-issued key) | the customer pays the subnet, we charge for orchestration, caching and the private path |
| **Team — `internal_bot`** | teams and bot operators, per caller id | 10 / hour, 30 / day per caller | per-seat, with the shared demo key removed from the path |

**Unit economics:** the demo tier is bounded by the global daily caps (a hard ceiling of a few dollars
per day for the whole install), so the free tier cannot run away. The paid tier is the customer'
subnet budget plus a margin on orchestration.

**What the free tier is for:** it is the top of the funnel *and* the load generator that keeps the
cache warm — every repeated claim costs the operator nothing on the subnet side.

*Say:* "The free tier is deliberately small and hard-capped. The product that pays is the one where
the customer brings the keys and buys the orchestration, the cache and the private path."

---

## Slide 12 — Roadmap & the ask

**Shipped (Phase 1–5)**: 5-subnet orchestrator with consensus guardrails · three surfaces on one
contract · SQLite verdict cache · three-tier auth, quotas, caps, circuit breaker, kill-switch ·
Remote MCP · measured benchmark suite · live pentest, cross-product E2E dry-run and release audit.

**Next**
1. **Live subnet credentials** — the last missing piece of the latency measurement.
2. **A published Core API hostname** (`api.sigi.app`) so the extension and the Bot point at a real
   origin.
3. **Publish `@sigi/mcp` to npm** and ship the extension ZIP with every release.
4. **Signed claims** — a signed verdict card a publisher can embed.
5. **Team tier** — per-seat keys and a shared dashboard.

**The ask**
- Bittensor subnet credits and compute for the live run (SN34 image forensics, SN22 evidence, SN23
  intent, SN4 TEE, SN64 synthesis).
- Introductions to media, trust & safety and AI-assistant teams.
- Judges: try [@SigiVerifyBot](https://t.me/SigiVerifyBot), the extension ZIP, or `npx -y @sigi/mcp`.

**Contact:** `github.com/maziazi-labs/sigi` · Apache-2.0

---

## Slide notes

- **Do not** claim the real-subnet round-trip latency; the published numbers measure Sigi itself and the
  deck says so explicitly. Over-claiming here is the one thing that would break a judge's trust of the
  rest of the numbers.
- **Do** mention that the Core API hostname is being published — it explains the current state of the
  install buttons honestly.
- If you are asked "how do you know the verdict is right?": the card shows the per-subnet signals and
  the sources; the consensus guardrail decides how disagreements are resolved; and the Mode Privat TEE
  path never caches, so it cannot be replayed.
- Keep the whole deck under 12 slides. The demo video carries the product; the deck carries the
  reasoning.
