# Contributing to Sigi

Thank you for contributing to Sigi. All contributions are licensed under the [Apache License 2.0](LICENSE).

## Prerequisites

- Node.js `>= 22.0.0`
- pnpm `10.x`

## Local Setup

```bash
pnpm install
cp .env.example .env
pnpm typecheck
pnpm test
pnpm build
```

## Pull Request Guidelines

1. Keep changes scoped to one logical area and follow Conventional Commits (`feat:`, `fix:`, `chore:`, `ci:`, `docs:`).
2. Ensure `pnpm typecheck`, `pnpm test`, and `pnpm build` pass locally before opening a PR.
3. Never commit secrets, `.env` files, or local SQLite database files.
