# Sigi Chrome Extension (Manifest V3)

Side Panel verification surface for Sigi. Highlights, image right-clicks, and
link right-clicks open the panel through `chrome.sidePanel.open()` from the
originating user gesture.

## Build

```bash
pnpm --filter @sigi/shared-types build
pnpm --filter @sigi/chrome-extension build
```

`dist/` is a directly loadable unpacked MV3 bundle (`chrome://extensions` ->
Developer mode -> Load unpacked).

The Core API origin is baked at build time. It defaults to the shared
`DEFAULT_CORE_API_ORIGIN` exported by `@sigi/shared-types`; override it with:

```bash
VITE_SIGI_CORE_API_URL=https://core-api.example.com pnpm --filter @sigi/chrome-extension build
```

`manifest.json` `host_permissions` must include the same origin. The checked-in
manifest keeps `http://localhost:8787/*` for local Core API development. The
built `dist/manifest.json` regenerates `host_permissions` from the same origin
the bundle calls, so a build against another Core API keeps the extension's
fetch permissions in sync — Chrome blocks a request whose origin is not covered
by a host permission.

## End-to-end suite

The Playwright suite runs in two modes.

| Mode | Command | What it does |
| :--- | :--- | :--- |
| `mocked` (default) | `pnpm --filter @sigi/chrome-extension test:e2e` | The Core API is mocked inside the spec (`context.route`), so the suite is hermetic and fast. This is the mode CI runs. |
| `live` | `pnpm --filter @sigi/chrome-extension test:e2e:live` | The suite starts a real Core API and builds the bundle against it, so the panel fetches over HTTP and the Core API spends real upstream calls. |

Both modes can also be selected with the `SIGI_E2E_MODE` environment variable
(`SIGI_E2E_MODE=live pnpm --filter @sigi/chrome-extension test:e2e`); the
`test:e2e:live` script sets it, so it needs a POSIX shell.

The live mode starts three things and cleans all of them up again, whether the
suite passes or fails:

1. **The five subnet stubs.** One local HTTP server stands in for BitMind,
   Desearch, Trishool, Targon and Chutes. It answers with the shapes the
   real adapters parse and counts every call, so the suite can prove that the
   Core API really spent an upstream call. No production API key is needed.
2. **The Core API.** The live mode builds the packages it needs and starts the
   compiled `apps/core-api/dist/server.js` — the same entry point the
   production image starts — against the stubs, with a temporary SQLite file
   that is removed afterwards.
3. **The MV3 bundle.** `vite build` runs with `VITE_SIGI_CORE_API_URL` pointing
   at that Core API, so the bundle and the generated `host_permissions` both
   cover the origin the suite really calls. The bundle that is left in `dist/`
   is therefore built against the local Core API — rebuild it before packaging
   a release.

The live mode drives the whole chain: the panel fetches the Core API over
HTTP, the Core API runs its production code path, the service worker stages a
context-menu payload for the panel, and the private mode leaves no trace in
`chrome.storage.*`.

Two things the live mode cannot cover locally: an **image** verification,
because the Core API fetches the image itself and its SSRF guard blocks the
loopback address the stub runs on, and a **native context-menu click**, which
no automated browser can produce — the suite dispatches the event inside the
service worker instead, so the real handler still runs.

## Data handling

- Non-TEE context-menu payloads travel through `chrome.storage.session`
  (`sigi_pending_verification`) and are removed once the Side Panel consumes
  them. Stale payloads older than two minutes are ignored, and the worker also
  purges them on a one-minute alarm, so a payload nobody opens does not sit
  in storage until the browser restarts.
- BYOK keys are stored in `chrome.storage.local` (`sigi_byok_api_key`) and sent
  as `X-API-Key`. Without a key the extension uses the shared `public_demo`
  key. Both are rate-limited by the Core API per client IP, so rotating the
  BYOK key does not grant a fresh quota bucket.
- Verdict sources are rendered as plain React text; anchors are restricted to
  `http:`/`https:` URLs. No HTML from the API is injected into the DOM.

## Mode Privat TEE

The toggle in the Side Panel restricts a request to `content_type: "text"`:
image and link inputs are disabled while it is on. The toggle, the input and
the verdict live in React memory only.

- The toggle state is never written to `chrome.storage.*`. The panel owns it
  and answers the service worker's question over `chrome.runtime` messaging, so
  the worker knows the mode without any storage trace.
- The question names the tab and the window the user acted in and carries a
  request id. Only the panel that serves that tab answers it, so a panel
  whose toggle differs can never decide whether a payload may be written.
- While the mode is on the worker stages **nothing**: a context-menu payload
  would copy the selected page text into `chrome.storage.session`, so it is
  dropped instead. The panel also refuses to consume staged content while the
  mode is on.
- When no panel answers, the worker stages nothing either: the payload is
  only written after a panel confirmed that private mode is off.
- A `503 PRIVATE_TEE_UNAVAILABLE` response fails closed. The panel says so and
  never retries against the public subnets on its own — switching to a public
  verification requires an explicit click on "Verify without Private Mode".

## Manual verification

The automated suites (`pnpm --filter @sigi/chrome-extension test:e2e` for the
mocked mode, `pnpm --filter @sigi/chrome-extension test:e2e:live` for the live
one, and the vitest unit tests) cover the text and TEE flows. The steps below
are the manual pass over every content type in a real Chrome, with the
expected result for each. Load `dist/` unpacked from `chrome://extensions`
first.

| Flow | Steps | Expected result |
| :--- | :--- | :--- |
| Text selection | Select a sentence on any page, right-click, choose "Verify selection with Sigi" | The Side Panel opens, the claim is pre-filled, and the panel verifies automatically — a verdict card with badge, trust score, reasons, sources and five subnet signals is rendered. Pressing "Verify with Sigi" again re-runs the same claim |
| Link | Right-click a link, choose "Verify link with Sigi" | The Side Panel opens on the "Link" tab with the target URL pre-filled and verifies automatically, sending `content_type: "url"` |
| Image | Right-click an image, choose "Verify image with Sigi" | The Side Panel opens on the "Image URL" tab with the image source pre-filled and verifies automatically, sending `content_type: "image"` |
| Mode Privat TEE | Enable the toggle, repeat the text selection flow | The "Link" and "Image URL" tabs are disabled, the panel shows the `zero-cache` / `zero-log` / `memory-only` badges, and `chrome.storage.local` / `chrome.storage.session` contain neither the submitted text nor the verdict |
| Fail-closed | Enable the toggle and submit text while Targon SN4 is unreachable | The panel shows `PRIVATE_TEE_UNAVAILABLE` with a fail-closed notice, and no request is retried against the public subnets until "Verify without Private Mode" is clicked |

Known rough edge: an image served from a `data:` or `blob:` URL (canvas,
data-URI images) cannot be verified, because only `http(s)` image sources are
accepted. The panel says so explicitly ("Unsupported image source: only
http(s) image URLs can be verified") instead of failing with a generic
validation error.

