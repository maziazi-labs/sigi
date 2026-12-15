# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Sigi, please report it privately via GitHub Security Advisories at `https://github.com/maziazi-labs/sigi/security/advisories/new` instead of opening a public issue.

## Security Architecture Highlights

- **Private Mode TEE Isolation**: Requests with `private_mode_tee: true` are strictly limited to `text` inputs from Chrome Extension or MCP `private_verify`, bypass SQLite caching and in-flight coalescing, redact payload logs, and fail closed (`HTTP 503 PRIVATE_TEE_UNAVAILABLE`) if Targon (SN4) is unreachable.
- **SSRF Protection**: Outbound URL/image fetches enforce `http:`/`https:` schemes, IP-pinned DNS resolution blocking RFC1918/loopback/link-local/IPv6 bogon ranges on every redirect hop (max 3 redirects), streaming 10 MB byte-limit abort, and magic-byte MIME verification.
- **MCP Indirect Prompt Injection Framing**: External evidence retrieved from X/web is wrapped in explicit `untrusted_external_evidence` JSON envelopes.
- **Quota & Abuse Controls**: 3-tier API authentication, per-IP rate limiting for shared demo keys and for bring-your-own-key traffic, per-subnet daily caps, and circuit breakers on upstream HTTP 429 or repeated timeouts.
- **Response Hardening**: Every Core API response carries the baseline security headers (CSP, HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `Permissions-Policy`, `Referrer-Policy`).

## The three tiers and how they are metered

| Tier | Accepted key | Quota bucket | Limit |
| :--- | :--- | :--- | :--- |
| `internal_bot` | `INTERNAL_BOT_API_KEY`, with a well-formed `X-Caller-Id: tg:<id>` | `internal_bot:<tg id>` | 10/hour, 30/day |
| `public_demo` | `PUBLIC_DEMO_API_KEY` | `public_demo:<client IP>` | 10/hour, 30/day |
| `judge_or_byok` | a key listed in `JUDGE_BYOK_API_KEYS` | `judge:<sha256(key)>` | 60/hour, 300/day |
| `judge_or_byok` | any other non-empty key (bring-your-own-key) | `byok:<client IP>` | 60/hour, 300/day |

The rule behind the table: **a caller must not be able to choose which bucket its request is counted
in.** The bucket follows an identity the caller cannot mint on demand.

- The `internal_bot` bucket follows the `X-Caller-Id` the bot signs, and the client IP is irrelevant.
- The `public_demo` bucket follows the client IP, because the shared demo key ships inside the
  Chrome Extension bundle and is therefore public.
- The `judge_or_byok` bucket follows the client IP for bring-your-own-key traffic, because the key
  is chosen by the caller: counting per key would let a caller mint a fresh bucket by rotating the
  key (issue #84). Rotating a BYOK key therefore does not buy more quota — the new key spends from
  the same `byok:<client IP>` bucket.
- A key that is listed in `JUDGE_BYOK_API_KEYS` is an operator-issued secret, so it keeps an
  identity-bound bucket `judge:<sha256(key)>`. Only the operator can put a key on that list, so
  this bucket cannot be minted by a caller. The trade-off is explicit: **rotating a judge key moves
  it to a new bucket** (the new key starts fresh at 60/hour, 300/day), and a judge key used from
  several IP addresses still shares one bucket.

## Abuse Model & Known Limitations

- **The `judge_or_byok` tier accepts every non-empty key.** A key that matches neither `INTERNAL_BOT_API_KEY` nor `PUBLIC_DEMO_API_KEY` is treated as a bring-your-own-key identity and is allowed 60 requests per hour and 300 per day, counted per client IP. Rotating the key does not create a new bucket, so the quota of one address is one quota. Rotating a shared key still **demotes** it to this tier instead of revoking it, and it now shares the quota of the caller's address. The spend is still bounded by the global per-subnet daily caps (`BITMIND_DAILY_CAP`, `DESEARCH_DAILY_CAP`, `CHUTES_DAILY_CAP`, `TARGON_DAILY_CAP`).
- **Per-IP metering needs a correct client address.** With the default of `0` the forwarding headers are ignored and every request behind a reverse proxy shares the proxy address as its quota bucket. Behind the production proxy it has to be `1`, otherwise the `public_demo` limit of 10 requests per hour is a single global bucket instead of a limit per client. The same collapse applies to the `byok:<client IP>` bucket of the `judge_or_byok` tier: with the wrong proxy hop count every bring-your-own-key caller behind that proxy shares one bucket of 60 requests per hour, so one caller can exhaust the quota of all the others.
- **The shared demo key is public by design.** The Chrome Extension ships the shared `public_demo` key inside its bundle, so it has to be treated as a public identifier: its protection is the per-IP rate limit and the per-subnet daily caps, never the key itself.

