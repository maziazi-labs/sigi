# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0](https://github.com/maziazi-labs/sigi/compare/v0.0.1...v0.1.0) (2026-12-13)


### Features

* implement canonical sha256 hashing and sqlite wal store ([#31](https://github.com/maziazi-labs/sigi/issues/31)) ([525af7d](https://github.com/maziazi-labs/sigi/commit/525af7df6aa5c6e72dce6ac5746535d512283eac))
* **subnets:** add standard path adapters for bitmind, desearch, trishool and chutes ([#30](https://github.com/maziazi-labs/sigi/issues/30)) ([f204683](https://github.com/maziazi-labs/sigi/commit/f2046833c05727516bf72bbd5bab8bd47b169fe1))

## [0.0.1] - 2026-12-13

### Added
- Initial Apache-2.0 TypeScript monorepo bootstrap (`packages/shared-types`, `apps/core-api`, `apps/telegram-bot`, `apps/chrome-extension`, `apps/mcp-server`, `apps/web`, `benchmarks`).
- Shared Zod v4 data contracts (`VerifyRequestSchema`, `VerdictCardSchema`, `ErrorCodeSchema`, `McpToolSchemas`).
- Core consensus engine (`consensus.ts`) and local regex scam fallback (`fallbackRules.ts`) with Vitest unit tests.
- GitHub Actions CI/CD workflows for monorepo verification, Cloudflare Workers web deployment, GHCR core container builds, and tagged product releases.
