# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0](https://github.com/maziazi-labs/sigi/compare/v0.2.0...v0.3.0) (2026-12-14)


### Features

* **web:** add Playwright E2E and WCAG AA suite for the install hub ([#53](https://github.com/maziazi-labs/sigi/issues/53)) ([b09a104](https://github.com/maziazi-labs/sigi/commit/b09a104232c74a3687cee6fa7fa0cc8afb8616f9))

## [0.2.0](https://github.com/maziazi-labs/sigi/compare/v0.1.0...v0.2.0) (2026-12-13)


### Features

* **core-api:** implement orchestrator with jalur a, jalur b and singleflight ([#36](https://github.com/maziazi-labs/sigi/issues/36)) ([7856244](https://github.com/maziazi-labs/sigi/commit/785624419c16a75d7f173eec170fef44bab7d5b3))
* **core-api:** mount the remote MCP Streamable HTTP route at POST /mcp ([#51](https://github.com/maziazi-labs/sigi/issues/51)) ([1f59565](https://github.com/maziazi-labs/sigi/commit/1f59565c6e8b6789b49ef43e437022969d4ef3ef))
* **extension:** land memory-only tee toggle and playwright e2e suite on main ([#47](https://github.com/maziazi-labs/sigi/issues/47)) ([24781c6](https://github.com/maziazi-labs/sigi/commit/24781c6edc6394c4be76398b7819c4ff8cec41e1))
* implement chrome extension mv3 side panel and context menus ([#27](https://github.com/maziazi-labs/sigi/issues/27)) ([b8390c4](https://github.com/maziazi-labs/sigi/commit/b8390c46c8f576d9537c4d635fa4dfe1ccd6d12e))
* ship astro install hub and how-it-works architecture page ([#37](https://github.com/maziazi-labs/sigi/issues/37)) ([39da77a](https://github.com/maziazi-labs/sigi/commit/39da77a61e141a8684b1403827556588af349bc7))
* **subnets:** add targon private mode tee adapter with fail-closed contract ([#34](https://github.com/maziazi-labs/sigi/issues/34)) ([721bc23](https://github.com/maziazi-labs/sigi/commit/721bc23ee6c950535369ac04da6011ec0ab3c2d6))


### Bug Fixes

* **ci:** repair lockfile corrupted by branch merge ([#52](https://github.com/maziazi-labs/sigi/issues/52)) ([a9e00cb](https://github.com/maziazi-labs/sigi/commit/a9e00cbf3fe4b9fd9dd0e48820aee9e8a0fc894b))
* **core-api:** enforce maintenance kill-switch per request ([#48](https://github.com/maziazi-labs/sigi/issues/48)) ([8960da4](https://github.com/maziazi-labs/sigi/commit/8960da4dbcf3c4bedd13d660dcb05b88075291e1))
* **core-api:** ignore comments in pentest XSS sink scan ([#50](https://github.com/maziazi-labs/sigi/issues/50)) ([a859396](https://github.com/maziazi-labs/sigi/commit/a859396f378c15973c04c3ee05c4680f98908e54))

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
