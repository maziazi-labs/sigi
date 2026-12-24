# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.1](https://github.com/maziazi-labs/sigi/compare/v0.4.0...v0.4.1) (2026-12-15)


### Bug Fixes

* **core-api:** answer a failing media fetch with a typed error ([#93](https://github.com/maziazi-labs/sigi/issues/93)) ([059d211](https://github.com/maziazi-labs/sigi/commit/059d2117605980de65c7fd286f80a3e5b3353b43))
* **core-api:** honour a daily cap of zero and reject an invalid cap ([#94](https://github.com/maziazi-labs/sigi/issues/94)) ([fbb625c](https://github.com/maziazi-labs/sigi/commit/fbb625c470f97b69b132fde2f43e936e6263f797))
* **security:** bind the judge_or_byok quota bucket to the client IP ([#96](https://github.com/maziazi-labs/sigi/issues/96)) ([094b926](https://github.com/maziazi-labs/sigi/commit/094b926f64a102f0d886fe0a66c90a9a1d1c2478))

## [0.4.0](https://github.com/maziazi-labs/sigi/compare/v0.3.0...v0.4.0) (2026-12-15)


### Features

* **benchmarks:** measure phase 4 latency and cost against web2 baselines ([#68](https://github.com/maziazi-labs/sigi/issues/68)) ([728830c](https://github.com/maziazi-labs/sigi/commit/728830c94cc35f070d4383da36f7f8c51b1c4ef3))
* **telegram-bot:** implement the SigiBot verify, quota and autoguard surface ([#70](https://github.com/maziazi-labs/sigi/issues/70)) ([fdab153](https://github.com/maziazi-labs/sigi/commit/fdab153a688bcc2f903c0a6e588e41930f84d07d))
* **telegram-bot:** tiered auto-guard escalation and media pipeline ([#64](https://github.com/maziazi-labs/sigi/issues/64)) ([08a279d](https://github.com/maziazi-labs/sigi/commit/08a279d1fe7d585fa2702430ebca16ae218796fc))


### Bug Fixes

* **chrome-extension:** harden private-mode staging ([#69](https://github.com/maziazi-labs/sigi/issues/69)) ([0d30a64](https://github.com/maziazi-labs/sigi/commit/0d30a641946d4b713f29681a821d321c2edd18ec))
* **deploy:** build the image from the sources and fail loudly when unconfigured ([#78](https://github.com/maziazi-labs/sigi/issues/78)) ([cc53658](https://github.com/maziazi-labs/sigi/commit/cc53658f2a2f14d9efc530110ff4f7c1ead2af5f)), refs [#77](https://github.com/maziazi-labs/sigi/issues/77)
* **deploy:** link the bot handle we own and smoke-test the deployment ([#90](https://github.com/maziazi-labs/sigi/issues/90)) ([13fe2fc](https://github.com/maziazi-labs/sigi/commit/13fe2fc1ba79907a023d9d979d13e1b9e83e8a54))
* **extension:** cover the build origin from a .env file ([#72](https://github.com/maziazi-labs/sigi/issues/72)) ([53300ae](https://github.com/maziazi-labs/sigi/commit/53300ae027a31470fab2e67cbcd2e6f8852ae191))
* **extension:** resolve the build origin from the same source on both sides ([#63](https://github.com/maziazi-labs/sigi/issues/63)) ([274d556](https://github.com/maziazi-labs/sigi/commit/274d556057e983fdd1461d29aee73fdac5e351f7))
* **extension:** scope the private-mode query to the tab the user acted in ([#67](https://github.com/maziazi-labs/sigi/issues/67)) ([6db8986](https://github.com/maziazi-labs/sigi/commit/6db89860199f113fd4e39dc94cd3dc45f325ce1f))
* **extension:** ship the generated manifest in the release zip ([#76](https://github.com/maziazi-labs/sigi/issues/76)) ([2890562](https://github.com/maziazi-labs/sigi/commit/289056271b80d3d332024dedd507a1bd666a151b)), refs [#75](https://github.com/maziazi-labs/sigi/issues/75)
* **release:** publish the products on a published release and record the pre-submission audit ([#91](https://github.com/maziazi-labs/sigi/issues/91)) ([7f16b42](https://github.com/maziazi-labs/sigi/commit/7f16b423edb13a4325bccfed17bdd257fe89a451))
* **security:** serve the baseline headers and document the abuse model ([#83](https://github.com/maziazi-labs/sigi/issues/83)) ([7e9a5da](https://github.com/maziazi-labs/sigi/commit/7e9a5da997ca0722b6c07648ce3fa4326770a77e))
* **telegram-bot:** keep the bot alive when a handler fails ([#74](https://github.com/maziazi-labs/sigi/issues/74)) ([78e8830](https://github.com/maziazi-labs/sigi/commit/78e883081d7fc6890e13d509b53efc72ea4f8050))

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
