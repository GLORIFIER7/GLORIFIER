# glorifier.pages.dev audit — 2026-12-10

## Observation scope

Audit of the public Cloudflare Pages site `https://glorifier.pages.dev/` on 2026-12-10 between about 23:00 UTC on 2026-12-09 and 00:00 UTC (06:00–07:00 Asia/Vientiane). The audit environment could not reach the site or its API directly, so live evidence comes from the repository's own scheduled production probes. Frontend behavior was checked against a local build of the deployed commit. This is not a full production certification, and it does not cover signed-in flows.

- Deployed Pages source: `a346cc81de0d28f2a009750c19e333b7114d775d` (`main`, PR #1377 merge).
  - **VERIFIED:** the Cloudflare Pages check run `148321707282` on that commit succeeded at 2026-12-09 13:09:49 UTC.
  - **PARTIALLY VERIFIED** that this is the build currently served: `main` had not moved since that check at audit time, but no Cloudflare Pages deployment record was inspected.
- Local audit: `vite build` of that commit, served with `vite preview`, loaded in headless Chromium at 1366×860 and 390×844 (mobile). Same-origin `/api`, `/auth` and `/mcp` calls were answered with a stub 503, and external requests were blocked and recorded. axe-core 4.10.2 checked accessibility.

## Results

Live rows report what the cited run observed at its own time. Those runs predate the audit window, so they describe the deployed commit `a346cc8` as it behaved then, not the state at the time of this audit.

| Area | Status | Observed at (UTC) | Evidence |
| --- | --- | --- | --- |
| Worker liveness `/api/health` | **VERIFIED** 200, `worker-ready`, layer `cloudflare-worker` | 2026-12-09 18:10 | Infrastructure Health run 48370607227, head `a346cc8` |
| Runtime verification `/api/runtime-verification?probeAi=false` | **VERIFIED** 200 for the Worker, site assets and the Neon Hyperdrive exact-count probe; authentication and AI not probed | 2026-12-09 18:10 | Same run |
| Unauthenticated `/api/app-state` | **VERIFIED** 401 (expected) | 2026-12-09 18:10 | Same run |
| Public end-to-end tests | **VERIFIED** 12 contract tests and 3 Playwright production tests passed | 2026-12-09 13:10 | Full-Stack E2E run 48309380712, head `a346cc8` |
| Authenticated end-to-end tests | **NOT VERIFIED** | — | No dedicated test credentials are configured |
| Landing page rendering | **VERIFIED (local build)**: no uncaught page errors, no horizontal overflow at either width | 2026-12-09 23:30 | Local audit |
| Accessibility (landing page) | **VERIFIED (local build)**: 0 axe-core violations at either width | 2026-12-09 23:30 | Local audit |
| Brand monitoring | **NOT OBSERVABLE** | 2026-12-09 17:42 | Brand Web Monitoring run 48364975882: the scan targets the legacy Railway URL, which requires authentication, and no webhook secret is configured |
| Optional application endpoint | **NOT VERIFIED** | 2026-12-09 18:10 | `GLORIFIER_HEALTH_URL` is not configured |

## Defect fixed in this change

Every page load, including anonymous visits, called `testFirestoreConnection()`, which read `test/connection` from Firestore with `getDocFromServer`. `firestore.rules` grants nothing under `/test` and its catch-all denies all reads, so this read could never succeed. Its handler only recognised the "offline" error, which hid the permission denial. The visible effect was a Firestore WebChannel connection (`firestore.googleapis.com`, plus `www.google.com` connectivity pings) opened for every visitor before sign-in.

The probe and its now-unused imports are removed. A regression test in `scripts/firebase-hosting-config.test.mjs` fails on `a346cc8` and passes with the fix. With the fix, an anonymous page load in the local audit contacted only `fonts.googleapis.com`, and the browser console logged five fewer messages. Firestore is still initialised for signed-in features: `subscribeToUserPolicy` and `subscribeToUserGrants` run only once a user is signed in.

## Findings that need an owner decision or configuration

1. **Overview evidence panel probes six non-Worker-native routes.** `/api/assets/verification`, `/api/valuation`, `/api/economic-os`, `/api/revenue/control-plane`, `/api/monetization/dashboard` and `/api/work-units/summary` have no Worker-native handler. Without `GLORIFIER_BACKEND_ORIGIN` and `GLORIFIER_BACKEND_ALLOWED_HOSTS`, `src/worker.ts` answers `503 BACKEND_ORIGIN_NOT_CONFIGURED`. The 2026-11-03 binding inventory did not include those bindings. The panel labels them truthfully as not available, but each visit logs six failed requests in the browser console. **Live response NOT VERIFIED** from this environment. Options: port the routes to Worker-native read models, or keep the truthful probes. Routing to the legacy Railway backend does not resolve this while that service is failing (item 2).
2. **Legacy Railway backend deployments fail health checks.** Deployments since `b9287a5` fail because its PostgreSQL project exceeded its 1024 MB limit. The previously deployed revision continues to serve. Resolving this needs a data-retention decision or a plan change; no data was modified.
3. **Authenticated production E2E** needs dedicated test credentials (`E2E_TEST_EMAIL`, `E2E_TEST_PASSWORD`) supplied as repository secrets.
4. **Brand monitoring** needs a reachable target (`BRAND_MONITOR_BASE_URL`) and its webhook secret before it can produce evidence.
5. **Workflow runtime deprecation (protected path, proposal only).** 17 workflows still use `actions/checkout@v4`, which targets Node.js 20; GitHub currently forces it onto Node.js 24 with a deprecation warning (for example `infrastructure-health.yml`). Bumping them to the release already used elsewhere in the repository is a protected-file change for the owner-controlled path.

## Lower-priority observations

- The static HTML is a client-rendered shell. Crawlers that do not run JavaScript see the title, description and Open Graph tags, plus a "Starting the application…" status. `public/startup-status.js` reports a failure state if the bundle does not start.
- `og:image` is served through the public `ipfs.io` gateway, so link previews depend on that gateway's availability.

## Security and cost

No deployment, production data write, secret change or paid service call was made during this audit. The local audit blocked all external requests.
