# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Sigi, please report it privately via GitHub Security Advisories at `https://github.com/maziazi-labs/sigi/security/advisories/new` instead of opening a public issue.

## Security Architecture Highlights

- **Private Mode TEE Isolation**: Requests with `private_mode_tee: true` are strictly limited to `text` inputs from Chrome Extension or MCP `private_verify`, bypass SQLite caching and in-flight coalescing, redact payload logs, and fail closed (`HTTP 503 PRIVATE_TEE_UNAVAILABLE`) if Targon (SN4) is unreachable.
- **SSRF Protection**: Outbound URL/image fetches enforce `http:`/`https:` schemes, IP-pinned DNS resolution blocking RFC1918/loopback/link-local/IPv6 bogon ranges on every redirect hop (max 3 redirects), streaming 10 MB byte-limit abort, and magic-byte MIME verification.
- **MCP Indirect Prompt Injection Framing**: External evidence retrieved from X/web is wrapped in explicit `untrusted_external_evidence` JSON envelopes.
- **Quota & Abuse Controls**: 3-tier API authentication, per-IP rate limiting for shared demo keys, per-subnet daily caps, and circuit breakers on upstream HTTP 429 or repeated timeouts.
