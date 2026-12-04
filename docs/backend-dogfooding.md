# App Health backend dogfooding

Tracking: [#63](https://github.com/sass-maker/app-health/issues/63).

App Health uses its own `@saas-maker/app-health` SDK and `/v1/ingest` contract
for endpoint summaries. The Backend view receives dashboard API failures and a
bounded health heartbeat by default. Set `APP_HEALTH_SELF_ENDPOINT_TELEMETRY=1`
when the full request volume and latency distribution are needed. Timing includes authentication
and handler work until a Response is returned; it excludes response-body
streaming, browser/network latency and background tasks.

Only normalized route, method, status, duration, timestamp and SDK protocol
metadata are sent. Project IDs, environment IDs in paths, query values,
headers, cookies and bodies are not copied. Collector routes, WebSocket/live
connections, assets, unknown routes and preflight requests are excluded.

## Activation

After explicit production approval:

1. Create a dedicated **environment-scoped private ingest key** for the existing
   App Health project's production environment. Do not use the public browser
   key or a product key requiring an environment selector.
2. Set that key as the Worker secret `APP_HEALTH_SELF_BACKEND_KEY`. Never put it
   in tracked config, browser config or a frontend environment variable.
3. Keep the existing `APP_HEALTH_DASHBOARD_HOST`, `APP_HEALTH_INGEST_HOST` and
   HTTPS `APP_HEALTH_INGEST_ORIGIN` bindings. The destination host is validated.
4. Release, visit the signed-in dashboard, and confirm `/v1/apps`, `/v1/endpoints`
   and `/v1/analytics/report` receipts in App Health's production Backend view.
   Confirm installation/last-seen and actual persisted measurements, not just
   HTTP success. Validate same-Worker custom-domain delivery on the live deploy.

No schema migration or new infrastructure is needed. Without the optional
secret, monitoring stays disabled. Revoking its dedicated key stops acceptance;
removing the secret also stops outbound delivery. This cannot replace external
monitoring of complete collector outages, since delivery uses App Health itself.

## Delivery and cost

The default producer sends failures on monitored dashboard routes (HTTP 4xx
and 5xx, including thrown exceptions). Known crawler 4xx responses are omitted.
Server errors retain their normal monitoring regardless of user agent. The first
successful health poll or eligible dashboard request provides a heartbeat, at most
once every five minutes per active Worker isolate. Other successes skip
transport, including known crawlers on dashboard routes. Multiple isolates can each emit
a heartbeat. This supports the 15-minute installation freshness check while
the route is being polled. In this mode the Backend view shows selected
samples. Total request volume, overall error rates and all-request latency
distributions require full endpoint telemetry.

Every selected request uses a request-scoped SDK client with one bounded retry
and a 1.5-second timeout. Delivery uses `waitUntil`. With full telemetry enabled
each eligible dashboard API request sends a summary. Collector routes remain
excluded in both modes.

## Verification

`apps/worker/test/self-backend.test.ts` covers SDK-to-collector delivery, latency,
fail-open behavior, response identity, privacy, concurrency and exclusions.
`pnpm --filter @app-health/worker run verify:accounts-runtime` exercises the
actual workerd SDK transport and collector with a synthetic scoped key, and
checks the persisted D1 route and installation receipt. Its outbound network is
local-only; it does not provision or contact production.

The Worker enables `global_fetch_strictly_public` so its own ingest hostname
re-enters Cloudflare's public routing instead of bypassing the Worker. This is
required for self-dogfooding; the ingestion exclusion prevents recursion. See
[Cloudflare compatibility behavior](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public).

## Production receipt — 2026-09-14

A dedicated environment-scoped key is installed as a Worker secret. The existing
App Health production environment now receives `/v1/apps`, `/v1/capabilities`,
`/v1/endpoints`, `/v1/health` and `/v1/installation/status` summaries. D1 confirmed
route inventory and endpoint capability timestamps. The signed-in Backend view
confirmed actual request counts, error rates and p50/p95 histogram values.
Initial values included 500 ms for `/v1/endpoints` and 100 ms for installation
status; sample counts are too small for a performance assessment. Metrics can
appear after the durable receipt because Analytics Engine ingestion is async.

The first rollout exposed missing same-Worker public routing; enabling the
compatibility flag restored delivery. Clean-checkout CI also exposed that the
Worker needs the SDK artifact before type checking; its typecheck command now
builds that workspace dependency first. No schema migration or SDK publication
was needed.
