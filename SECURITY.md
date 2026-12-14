# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Sigi, please report it privately via GitHub Security Advisories at `https://github.com/maziazi-labs/sigi/security/advisories/new` instead of opening a public issue.

## Security Architecture Highlights

- **Private Mode TEE Isolation**: Requests with `private_mode_tee: true` are strictly limited to `text` inputs from Chrome Extension or MCP `private_verify`, bypass SQLite caching and in-flight coalescing, redact payload logs, and fail closed (`HTTP 503 PRIVATE_TEE_UNAVAILABLE`) if Targon (SN4) is unreachable.
- **SSRF Protection**: Outbound URL/image fetches enforce `http:`/`https:` schemes, IP-pinned DNS resolution blocking RFC1918/loopback/link-local/IPv6 bogon ranges on every redirect hop (max 3 redirects), streaming 10 MB byte-limit abort, and magic-byte MIME verification.
- **MCP Indirect Prompt Injection Framing**: External evidence retrieved from X/web is wrapped in explicit `untrusted_external_evidence` JSON envelopes.
- **Quota & Abuse Controls**: 3-tier API authentication, per-IP rate limiting for shared demo keys, per-subnet daily caps, and circuit breakers on upstream HTTP 429 or repeated timeouts.
- **Response Hardening**: Every Core API response carries the baseline security headers (CSP, HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `Permissions-Policy`, `Referrer-Policy`).

## Abuse Model & Known Limitations

- **The `judge_or_byok` tier accepts every non-empty key.** A key that matches neither `INTERNAL_BOT_API_KEY` nor `PUBLIC_DEMO_API_KEY` is treated as a bring-your-own-key identity and is allowed 60 requests per hour and 300 per day, counted per key hash. A caller can therefore mint unlimited quota buckets by varying the key, and rotating a shared key demotes the old key to this tier instead of revoking it. The spend is still bounded by the global per-subnet daily caps (`BITMIND_DAILY_CAP`, `DESEARCH_DAILY_CAP`, `CHUTES_DAILY_CAP`, `TARGON_DAILY_CAP`).
- **`TRUSTED_PROXY_HOPS` decides the client identity.** With the default of `0` the forwarding headers are ignored and every request behind a reverse proxy shares the proxy address as its quota bucket. Behind the production proxy it has to be `1`, otherwise the `public_demo` limit of 10 requests per hour is a single global bucket instead of a limit per client.
- **The shared demo key is public by design.** The Chrome Extension ships the shared `public_demo` key inside its bundle, so it has to be treated as a public identifier: its protection is the per-IP rate limit and the per-subnet daily caps, never the key itself.

