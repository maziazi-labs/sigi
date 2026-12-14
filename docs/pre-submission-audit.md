# Pre-Submission Security, CI & Release Audit (issue #14)

Date of the audit: 2026-12-14 · Commit under test: `7e9a5da` (`origin/main`) · Result: **PASS with
five owner actions listed in §7**.

This document is the audit asked for by issue #14: the state of the CI pipeline on `main`, the
hygiene of the repository (no secrets in the history, the internal agent docs stay untracked), and the
readiness of the release pipeline that has to publish the three products.

---

## 1. The CI pipeline on `main`

Every push to `main` runs `.github/workflows/pipeline.yml`. The last six pushes are green:

```
$ gh api repos/maziazi-labs/sigi/actions/runs --jq '.workflow_runs[] | select(.head_branch=="main") | "\(.name) \(.status) \(.conclusion) \(.created_at) \(.head_sha[0:7])"'
pipeline completed success 2026-12-14T14:09:37Z 7e9a5da
pipeline completed success 2026-12-14T13:46:10Z 78e8830
pipeline completed success 2026-12-14T10:05:27Z cc53658
pipeline completed success 2026-12-14T09:50:19Z 005b05f
pipeline completed success 2026-12-14T09:20:27Z 2890562
pipeline completed success 2026-12-14T09:14:48Z 7643872
```

The jobs of the newest run (`7e9a5da`):

```
secrets: success          # gitleaks 8.30.1 over the pushed commits
changes: success
cloudflare ready: success
workspace: success        # install, build, typecheck, test, image build, pnpm audit, MV3 e2e
title: skipped            # only for pull requests
web: skipped              # no change under apps/web
web deploy: skipped
ci gate: success          # the required check
versioning / release: success
```

**The required check `ci gate` is green on `main`.**

## 2. No secrets in the git history

The `secrets` job of the pipeline runs gitleaks, but on a push it only scans the pushed commits. The
full history was therefore scanned separately, on a clean clone of `main`:

```
$ gitleaks detect --source . --no-banner --redact --log-opts="--all"
INF 137 commits scanned.
INF scanned ~2080486 bytes (2.08 MB) in 124ms
INF no leaks found
```

**Zero leaks over all 137 commits.**

The tracked tree carries no credential either:

```
$ git ls-files | grep -E "\.env|\.db$"
.env.example
```

`.env.example` holds only placeholders (`change-me-internal-bot-key`, `sigi-public-demo-key`) and empty
subnet key fields.

## 3. The internal agent docs stay untracked

`.gitignore` keeps the local working documents out of the repository:

```
$ git ls-files | grep -iE "AGENTS\.md|SPEC\.md|PLAN\.md|GOLDFISH|Dokumentasi|TASKS\.md|REVIEW_NOTES|GOAL\.md|\.zcode"
(no output)
```

The repository `.gitignore` already covered `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `SPEC.md`, `PLAN.md`,
`TASKS.md`, `GOLDFISH_REVIEW.md`, `.cursor/`, `.claude/`, `.agent/`, `.agents/` and `.dev/`. This audit
added the four names that were still missing from the repository file — `Dokumentasi.md`,
`REVIEW_NOTES.md`, `GOAL.md` and `.zcode/` — so that a fresh clone of the repository is protected too,
not only a workstation that has the global excludes file.

## 4. Dependency audit

The `workspace` job of the pipeline runs `pnpm audit --prod --audit-level=high`; it is green. The full
report on `main`:

```
$ pnpm audit --prod --audit-level=high
3 vulnerabilities found
Severity: 3 moderate
audit exit: 0

$ pnpm audit --prod --json | jq '.metadata.vulnerabilities'
{"info": 0, "low": 0, "moderate": 3, "high": 0, "critical": 0}
```

All three advisories are in **`css-what@7.0.0`**, pulled in by `svgo@4.1.0` → `css-select@6.0.0` →
`svgo`, which is a dependency of **Astro** — the build tool of the web portal:

| Advisory | Severity | Fixed in |
| :--- | :--- | :--- |
| `css-what` accepts and re-emits raw CSS structural delimiters in selectors | moderate | `>= 8.1.0` |
| `css-what` deeply nested selectors overflow the parser call stack | moderate | `>= 8.1.0` |
| `css-what` serializing deeply nested selector ASTs exhausts the call stack | moderate | `>= 8.1.0` |

They are **build-time only**: the affected code path is the CSS optimiser of the static site build, not
the shipped Core API, the Bot, the Extension or the MCP server. No high or critical advisory exists,
and the gate of the pipeline stays green. Upgrading `css-what` needs an Astro/`svgo` upgrade, which is
a dependency change and therefore outside the scope of this audit.

## 5. The release pipeline was broken — two defects

`v0.1.0`, `v0.2.0` and `v0.3.0` exist as GitHub Releases, but **none of them carries a product**:

```
$ for t in v0.1.0 v0.2.0 v0.3.0; do gh release view $t --repo maziazi-labs/sigi --json tagName,assets; done
{"assets":[],"tagName":"v0.1.0"}
{"assets":[],"tagName":"v0.2.0"}
{"assets":[],"tagName":"v0.3.0"}

$ gh api /orgs/maziazi-labs/packages/container/sigi/versions
{"message":"Package not found.","status":"404"}     # the GHCR image was never published
```

The workflow that should have published them ran exactly once, and failed:

```
$ gh run list --repo maziazi-labs/sigi --workflow=release-products.yml --limit 10
completed  failure  chore(main): release 0.1.0 (#33)  release-products  v0.1.0  push  49147439370  22s
```

### Defect 1 — the trigger never fired for the release-please tags

The workflow was triggered by `push: tags: v*`. release-please creates the tag **through the GitHub
API**, which does not emit a `push` event, so `v0.2.0` and `v0.3.0` never triggered the workflow at
all — there is no run for them. Only `v0.1.0`, whose tag was pushed with git, produced a run.

**Fix:** the workflow now runs on the **published release** (`on: release: types: [published]`), which
is the event release-please really emits, and keeps a manual dispatch with a `tag` input for
backfilling an existing release.

### Defect 2 — a pinned action SHA did not exist

The run of `v0.1.0` failed while resolving a pinned action:

```
##[error]Unable to resolve action `docker/login-action@9780b0c442fbb1117ed29e0efdff1e18412f7f67`,
          unable to find version `9780b0c442fbb1117ed29e0efdff1e18412f7f67`
```

The pinned SHA was mistyped: the real `v3.3.0` SHA is `…12f7567`. The image job therefore never ran,
and the Chrome Extension job fell into its `gh release create` fallback — with the release not
existing yet, the upload step could not attach the ZIP to the release that the release job was about
to create.

**Fix:** the action is pinned to the SHA of `docker/login-action` **v3.7.0**
(`c94ce9fb468520275223c153574b00df6fe4bcc9`), which resolves.

### Defect 3 — the npm publish could not be gated safely

The publish step was gated with `if: env.NODE_AUTH_TOKEN != ''` while `NODE_AUTH_TOKEN` was defined on
the step itself, so the decision depended on a step-level `env` value that only existed for that very
step, and the decision itself was never visible in the job log.

**Fix:** the token is a job-level environment variable and a dedicated step decides with the value it
already has; the publish step then runs on that decision, and the decision is printed in the job log.
When `NPM_TOKEN` is not configured the job reports a notice and the pipeline stays green.

## 6. What the fixed workflow publishes

| Trigger | Job | Product |
| :--- | :--- | :--- |
| `release: published` (and `workflow_dispatch` with `tag`) | `core-image` | `ghcr.io/maziazi-labs/sigi:<version>` and `:latest` |
| | `chrome-extension` | `sigi-extension-<version>.zip` attached to the GitHub Release |
| | `mcp-publish` | `@sigi/mcp` on npm, when `NPM_TOKEN` is configured |

The version comes from `github.event.release.tag_name` on a published release and from the `tag` input
on a manual run, so the three products always carry the same version.

## 7. Owner actions that are still open

| # | Action | Why it cannot be done from the repository |
| :--- | :--- | :--- |
| 1 | **Publish the `api.sigi.app` DNS record** and set the repository variable `SIGI_CORE_API_HEALTH_URL=https://api.sigi.app/health` | DNS and repository settings are outside the code. The Core API half of the CI smoke test stays inactive until this is done (PR #89). |
| 2 | **Create the `@sigi` scope on npm and set `NPM_TOKEN`** | `@sigi/mcp` cannot be published without an npm organisation that owns the scope; the workflow skips the publish with a notice while the token is missing. |
| 3 | **Merge this PR** | The release workflow can only be dispatched from the default branch, so the fix has to be on `main` before the products can be published for an existing release. |
| 4 | **Enable repository *Private vulnerability reporting*** | The repository setting is not writable with the worker token (`PATCH` → `404`). |
| 5 | **Consider secret scanning and push protection** | GitHub secret scanning is not enabled for the repository. |
| 6 | **Check the visibility of the GHCR package after the first publish** | A container package that is published by a workflow starts with its own visibility, which is independent of the (public) repository. The image has to be pullable **anonymously** for the judges, so the package `maziazi-labs/sigi` has to be set to *public* in the package settings. |

## 8. How to publish the products for an existing release

After this change is on `main`:

```bash
gh workflow run release-products.yml --repo maziazi-labs/sigi --ref main -f tag=v0.3.0
gh run watch $(gh run list --repo maziazi-labs/sigi --workflow=release-products.yml --limit 1 \
  --json databaseId --jq '.[0].databaseId')
gh release view v0.3.0 --repo maziazi-labs/sigi --json assets
```

The next release that release-please publishes does the same **automatically**, without the manual
dispatch.
