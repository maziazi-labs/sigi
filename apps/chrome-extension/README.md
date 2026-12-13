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

The Core API origin is baked at build time:

```bash
VITE_SIGI_CORE_API_URL=https://api.sigi.app pnpm --filter @sigi/chrome-extension build
```

`manifest.json` `host_permissions` must include the same origin. The checked-in
manifest allows the production API and `http://localhost:8787` for local Core
API development. The built `dist/manifest.json` regenerates `host_permissions`
from the same origin, so a build against another Core API keeps the
extension's fetch permissions in sync — Chrome blocks a request whose origin
is not covered by a host permission.

## Data handling

- Non-TEE context-menu payloads travel through `chrome.storage.session`
  (`sigi_pending_verification`) and are removed once the Side Panel consumes
  them. Stale payloads older than two minutes are ignored.
- BYOK keys are stored in `chrome.storage.local` (`sigi_byok_api_key`) and sent
  as `X-API-Key`. Without a key the extension uses the shared `public_demo`
  key, which the Core API rate-limits per IP.
- Verdict sources are rendered as plain React text; anchors are restricted to
  `http:`/`https:` URLs. No HTML from the API is injected into the DOM.
