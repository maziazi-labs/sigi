# Demo Video Rundown — 3 to 5 minutes

The script for the HackQuest submission video of issue #15. It is a **rundown**, not a screen
recording: every shot below says what is on the screen, what the narrator says, and which measured
number backs the claim. The figures are the ones the dry-run of issue #23 actually produced — see
[`docs/e2e-dry-run.md`](e2e-dry-run.md).

**Target length: 4:30** with all ten shots — the issue asks for 3 to 5 minutes. The cut points are
marked: drop **shot 9** (the numbers can live on a slide instead) for 4:00, and drop **shot 6** as well
for 3:20.

---

## Pre-flight (before you press record)

| # | Check | Command / place |
| :--- | :--- | :--- |
| 1 | The bot answers | open `t.me/SigiVerifyBot`, press **Start**, send one word — it must answer |
| 2 | The Core API is published | `curl -sS -o /dev/null -w '%{http_code}\n' https://api.sigi.app/health` → `200` |
| 3 | The extension ZIP is downloadable | [releases](https://github.com/maziazi-labs/sigi/releases) → `sigi-extension-v*.zip` present |
| 4 | The extension is loaded | `chrome://extensions` → the Sigi entry is on, Side Panel opens |
| 5 | The MCP server runs | `npx -y @sigi/mcp` starts and answers `tools/list` |
| 6 | The web portal is up | [sigi-web.maziazi.workers.dev](https://sigi-web.maziazi.workers.dev/) → `200` |
| 7 | The recording is clean | 1920×1080, no personal notifications, Telegram logged out of other chats |

> If check 3 or 5 fails — the ZIP and the npm package are published by the release workflow, which only
> runs after the release fix is on `main` — fall back to the local build: `pnpm build`, then load
> `apps/chrome-extension/dist` as an unpacked extension and start the MCP server with
> `SIGI_CORE_API_URL=https://api.sigi.app node apps/mcp-server/dist/index.js`. Say plainly that you are
> running the local build.

> If check 2 fails, the Core API half of the video cannot be recorded live. In that case use the
> recorded dry-run evidence of issue #23 (the screenshots of the verdict cards) and say openly that
> the API is not published yet.

---

## Shot 1 — the problem (0:00 – 0:20)

**On screen:** a chat screenshot with a fake giveaway message — "Claim your 500 USDT airdrop before
23:00, seed phrase required" — and a screenshot of an AI answer that states the same claim as fact.

**Narrator:**
> "A recycled claim costs money twice: once when you believe it, and once when an AI assistant repeats
> it as fact. Checking it needs a browser tab, a fact-checker and patience — so nobody checks it."

---

## Shot 2 — what Sigi is (0:20 – 0:45)

**On screen:** the web portal home page, scrolling to the three install buttons
([t.me/SigiVerifyBot](https://t.me/SigiVerifyBot), the extension ZIP, `npx -y @sigi/mcp`).

**Narrator:**
> "Sigi is a truth and verification layer. One Core API asks five Bittensor subnets what they can prove
> about a claim, an image or a link, and returns one verdict card that names every subnet that was
> consulted. Same answer, three surfaces: Telegram, the browser, and your AI assistant."

**Cut point.** If you are already at 0:55, skip to shot 4.

---

## Shot 3 — Telegram Bot: the scam claim (0:45 – 1:25)

**On screen:** Telegram, DM with `@SigiVerifyBot`. Send the recycled scam text. The Verdict Card appears.

**Narrator:**
> "Forward a recycled giveaway claim to the bot. In under two seconds the card comes back with a trust
> score, the reasons, and the name of every subnet that was consulted — Desearch for the evidence,
> Trishool for the scam intent, Chutes for the evidence risk."

**Point the cursor at the `signals` block.** The three rows have to be readable on the recording:
`SN22_DESEARCH — ok, risk 0.20`, `SN23_TRISHOOL — ok, risk 0.20`, `SN64_CHUTES — ok`.

**Do not** say the round-trip time of the real subnets here — the SLO claim comes in shot 8.

---

## Shot 4 — Telegram Bot: the image (1:25 – 1:55)

**On screen:** send the same claim as a **screenshot image** of the giveaway post (or the recycled
image file). The card comes back with BitMind in the signals.

**Narrator:**
> "The same claim as an image. Now BitMind joins: it is the image-forensics subnet, and the card shows
> what it found — whether the picture was manipulated or synthesised."

**Measured:** the image card showed `SN34_BITMIND — ok, risk 0.10 — BitMind isAI=false confidence=0.10`
and the upstream counter moved by exactly three calls.

---

## Shot 5 — Telegram Bot: the cache (1:55 – 2:05)

**On screen:** send the **same text again**.

**Narrator:**
> "Send it again and the verdict is served from the cache — 23 milliseconds, and not one subnet call is
> spent."

**Measured:** `"cached": true`, wall clock **23.6 ms**, upstream counter 296 → 296.

---

## Shot 6 — Chrome Extension: the Side Panel (2:05 – 2:45)

**On screen:** Chrome, any article. Select a sentence, right-click → Sigi. The Side Panel opens with
the verdict card.

**Narrator:**
> "The same verdict, where the claim actually is. Select text in the browser, right-click, and the Side
> Panel shows the card — with the evidence sources attached."

---

## Shot 7 — Chrome Extension: Mode Privat TEE (2:45 – 3:15)

**On screen:** open the Side Panel settings, switch **Mode Privat TEE** on, paste a sensitive sentence
("the acquisition closes in March"), verify.

**Narrator:**
> "Turn on Mode Privat TEE and the request leaves the standard path: only Targon, the confidential
> compute subnet, answers it. Nothing is cached, nothing is written to browser storage — in private mode
> the extension refuses to even stage a selected text, because that would mean storing it."

**Measured:** exactly **one** upstream call (`/targon/v1/chat/completions`), the other four subnets
`SKIPPED`, `chrome.storage.session` empty, and **no** `verification_cache` row in the Core API
database for that request.

---

## Shot 8 — MCP in an AI assistant (3:15 – 3:45)

**On screen:** Claude Desktop or Cursor with the Sigi MCP server connected. Ask: *"Use sigi to verify
this claim: the Eiffel Tower was completed in 1889 in Paris."*

**Narrator:**
> "And inside an AI assistant. The same four tools — verify_claim, verify_image, grounded_research,
> private_verify — over the Model Context Protocol, so the assistant can check before it answers
> instead of guessing."

**Measured:** the MCP stdio transport and the remote `POST /mcp` transport both answered all four
tools with a verdict card; the upstream counter moved by exactly one call per tool.

---

## Shot 9 — the numbers (3:45 – 4:15) *(optional cut)*

**On screen:** the benchmark table on the web portal (`/how-it-works`), or `benchmarks/RESULTS.md`.

**Narrator:**
> "The measured numbers, from the same runner that produced the evidence in the repository: 81 requests
> with no failure, p95 of 3.8 milliseconds for text and URL claims, cache hits at 0.7, and the cost of
> one verified claim — 1.8 cents per thousand."

**Careful:** say *"the measured cost per thousand verifications is $1.82"*, not "1.8 cents per
thousand". $1.82 per 1,000 calls is **$0.00182 per call**.

---

## Shot 10 — the close (4:15 – 4:30)

**On screen:** the repository page and the releases page.

**Narrator:**
> "Sigi is Apache-2.0, the repository has the full drill evidence — the kill-switch test, the quota
> test, the secret scan — and the extension ZIP and the MCP server are linked below. Thanks."

---

## Numbers you may claim on camera

Only these, and only with the wording on the left:

| You may say | You may **not** say |
| :--- | :--- |
| "the card names every subnet that was consulted" | "every subnet was consulted on every claim" — SN34 and SN4 are used selectively |
| "cache replay costs 23 milliseconds and no subnet call" | "the whole system answers in 23 ms" — that is the cached path |
| "the Core API path measures p95 7.6 ms on text" | "the full verification takes 7.6 ms" — the upstream round-trip is not in that number |
| "a text verification costs $0.00182" | "verification is free" |
| "the kill-switch stopped the upstream spend in 1.15 seconds" | "the kill-switch is instant" |
| "the verdict card is auditable" | "the verdict is always right" — the card shows the evidence, the reader decides |

## If something is broken during the recording

Do not re-record the whole thing. Cut to the next shot and say what happened — judges value a working
product, but they notice a hidden failure. The fallback for every surface is the evidence in
`docs/e2e-dry-run.md`, which shows the same flows against the same deployment artifact.
