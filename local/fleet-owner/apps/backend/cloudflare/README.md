# Cloudflare hosting preparation

Part of [#617](https://github.com/sass-maker/site-health/issues/617). This is a
storage/authentication port, **not a completed migration or a deployable cutover**.
The existing Node owner service remains authoritative and unchanged in operation.
No production resources, configuration values, credentials or owner data are
created, read, transferred or changed by the tests.

## Runtime boundaries

- The existing Astro static build and UI remain in `apps/web`. Every asset runs
  through the Worker before serving; HTML and assets require the same signed
  Access owner assertion as APIs. `workers.dev` and version previews are disabled.
- Three SQLite Durable Objects coordinate the dashboard, brand evidence and
  App Store public cache/allowances separately, using one identity per owner/store.
  Business methods execute synchronously inside each object. Node adapters retain
  SQLite files, WAL, permissions, explicit transactions and interruption journals.
- R2 holds private immutable, content-addressed evidence documents. A persisted
  runtime manifest references typed catalog/dashboard/coverage/spend/capability
  snapshots. It is a read-only projection of the canonical owner-local catalog,
  never another editable catalog. No URL maps arbitrary R2 keys or native paths.
- Job claims, retry leases, fencing and cancellation are durable. A collector
  receipts for Clarity and App Health usage/revenue follow verified immutable R2
  publication and an atomic fenced metadata/progress commit. Production external collectors publish signed, validated observations from
  GitHub-hosted runners. Manual consumer-assistant and device-origin signals retain
  their source-specific acquisition boundaries. No container-local disk is authoritative.
- Signed Access verification is shared with the Node hosted adapter: RS256,
  configured issuer/audience/owner, expiry/issued-at and exact HTTPS origin.
  Missing configuration and key outages fail closed; there is no loopback trust.

The example config has placeholders and is never used by the tests. Its initial
compatibility date is `2026-07-30`, matching pinned Miniflare `4.20260730.0` and
workerd `1.20260730.1`, the latest registry versions available when prepared.
A later date bump requires provider/runtime qualification. Logs and traces are
configured; provisioned Access, routes, bindings and retention remain operator work.

## Coverage and remaining work

| Boundary | Implemented in this unit | Still required before cutover |
| --- | --- | --- |
| Three stores | Shared domain cores, real DO SQL transactions, full-table snapshots | Independent storage/migration review and owner-data staged rehearsal |
| Snapshot integrity | Schema/count/digest/rowid/sequence checks, empty-stage import, replay and idempotent receipt | Evidence/artifact/PSI-history and cloud-job recovery manifests; final freeze/watermark; publication tooling |
| Owner authentication | Shared Access JWT rule; private assets/API/R2 denial; exact Origin/JSON/body bounds | Provisioned owner Access and real hosted denial/recovery proof |
| Readiness, projects, collections | Existing projection/save rules on DO SQL | Real complete catalog build and route/page acceptance |
| Six outcome reads | Existing bounded outcome/freshness contracts from immutable evidence | Qualified live acquisition/publication and attributed native artifact references |
| UI Library, capabilities, spend, Clarity | Independent typed reads; full shared Clarity projection with TTL/receipts; production daily account usage estimates | Actual catalog/evidence migration and live provider proof |
| Brand profile/prompts/growth/actions/drafts | Existing project-scoped business routes and storage | Durable resumable AI/community/brief runner; scheduled work |
| App Store | Existing Apple HTTP and AI proposal routes; durable allowances/cache | Real credential-binding qualification (synthetic Worker provider fixtures are covered) |
| Metric jobs | Durable batching, fenced publication, bounded retry, prefill and daily/three-day HTTP schedules | Other acquisition/import backends, cloud control recovery and live credential qualification |
| Browser-private work | Existing JSON export/preview/atomic import retained | Synthetic two-origin test and owner-operated exports/imports |
| Cloud release | Example config and Worker bundle with forbidden-Node-import guard | Provisioning, full checks/review, private build, upload, cutover and live proof |

| Collector | Cloud state |
| --- | --- |
| Laboratory performance | Qualified production GitHub runner measures both Lighthouse presets and publishes bounded medians. Historical PSI observations remain available with original provenance. |
| Domain Rating | Qualified production workflow uses the existing Ahrefs free batch API and signed publication. |
| GEO and pooled AI | Existing manual validation/import workflows must be ported; no new live discovery automation is implied |
| Search Console | Qualified production workflow uses isolated read-only Google OAuth for target-level analytics and inspection. The explicitly configured federation alternative remains supported. Fixed URL cohorts need separate enrollment and due-window execution. |
| Clarity, App Health usage, revenue | Production durable HTTP schedules use qualified provider bindings. Missing or failed coverage retains dated prior evidence and reports unavailable. |
| Brand API checks/community/briefs | Hosted owner schedules and manual routes use durable interruption recovery, bounded public sources and the dedicated Free AI gateway when configured. |
| Apple research and AI proposals | Existing request routes, cloud owner workspace persistence and scheduled opted-in Apple research use shared durable allowances/cache. |
| Native/local observations | Typed `authenticated-native-feed` storage only; feed authentication/ingestion and attribution pending |

The runtime manifest enables individual HTTP families through `collectors` entries
(`enabled`, optional `schedule: true`). Credential binding names are
`APP_HEALTH_READ_TOKEN` and `CLARITY_API_TOKEN_<NORMALIZED_PROJECT_ID>`; no secret is
stored in catalog/evidence/job payloads. `SITE_HEALTH_WRITER_ROLE` defaults to
staging. Production owner mutations and scheduled HTTP collection require the
verified production seed and activation described below.

Internally queued jobs retain the existing public `running` state so the unchanged
clients poll and reconnect to the same run. Headerless starts coalesce active
identical jobs; explicit idempotency keys retain distinct retry identities. Each
batch pins target IDs and catalog/policy digests, covers at most four App Health
projects (one Clarity export), and permits three claims at an unchanged progress
offset. Successful progress resets the batch budget. Failed scheduled prerequisites
write a bounded unavailable receipt and advance cadence without erasing evidence.
A cancelled/expired lease cannot advance an evidence pointer, receipt or progress.
R2 publication is verified by read-back hash, including existing immutable keys.

Unconfigured refreshes return an explicit 503 and retain existing evidence.
Missing evidence is not zero. This unit does not claim collector or full-route
parity merely because a read-only snapshot can be rendered.

## Verification

`pnpm run test:cloudflare` bundles a synthetic-only fixture and runs actual workerd
SQLite Durable Objects and private R2. The fixture exposes test-only RPC helpers;
it is never the production entrypoint. Tests exercise full-store snapshot replay,
restart/eviction, rollback, duplicate/conflicting writes, job fencing/cancellation,
signed owner/issuer/audience/time/origin checks, private HTML/assets/API/R2, body
bounds and synthetic route reads. Additional HTTP fixtures exercise actual client
polling, fresh/zero/partial/retained values, namespace-preserving revenue, Clarity
TTL, independent-source corruption, retries/cancellation, pinned catalog changes,
staging and schedules, and checkpointed publication through full runtime restart. Existing Node test runners remain authoritative.
`pnpm run build:cloudflare` rejects unsupported disk/process/SQLite imports.

## Read-only staging seed

Staging has its own App Health Worker, hostname, three Durable Object stores and
private R2 bucket. Start from `wrangler.staging.example.jsonc`. Bind a staging-only
Access application and keep direct Worker, preview and R2 access disabled. This
example leaves trigger and route setup to the staging deployment.

Supply checked SQLite snapshots taken at the same watermark and a reviewed
evidence JSON file outside Git. The evidence file has six keys: `catalog`,
`dashboard`, `uiLibrary`, `capabilities`, `spend`, and `clarityPolicy`. Their
values are the existing typed evidence documents (see the synthetic HTTP acceptance
test for their shapes). Use the same private catalog revision to build the web assets.
The seed omits browser IndexedDB and native evidence files. Transfer them through
their existing exports and validate their coverage separately.

```sh
node scripts/prepare-staging-seed.mjs \
  --stage staging-fleet-rehearsal --revision "$SOURCE_COMMIT" --watermark "$WATERMARK" \
  --dashboard "$DASHBOARD_SNAPSHOT" --brand "$BRAND_SNAPSHOT" --app-store "$APP_STORE_SNAPSHOT" \
  --evidence "$EVIDENCE_JSON" --output "$PRIVATE_SEED_FILE"
```

Upload the resulting private file to `staging-seeds/<digest>.json` in the staging
bucket. Set `SITE_HEALTH_STAGING_SEED_DIGEST` to the printed digest and
`OWNER_STORE_ID` to the printed staging identity. Run the staging scheduled handler
with a temporary staging-only trigger. The authenticated stage stays unavailable
until the three stores replay with matching digests and the six evidence documents
pass read-back checks. An interrupted import retries against the same bundle.
Use a fresh staging identity for a different bundle.

Verify authenticated reads and unauthenticated denials, then remove the temporary
trigger. A matching seed is a no-op after publication. The seed has a 16 MiB
encoded limit and runs with collectors, provider calls, and application
writes disabled. The synthetic acceptance test exercises this path in workerd. Provider
resource limits and a deployment with actual owner data require hosted verification.

## Hosted staging collection

The staging Worker prepares a bounded target manifest after a seed has verified.
Use the private `COLLECTOR_TARGETS` bucket for the manifest and
`COLLECTOR_EXCHANGE` for fresh observations. All three hosted runners use the GitHub OIDC exchange below. SQLite snapshots and the original evidence stay in
the owner-only evidence bucket.

Set `SITE_HEALTH_STAGING_COLLECTIONS=1` in staging and configure a staging cron.
Each tick gets at most one dashboard evidence object and one feed per family,
checks the manifest header, and writes a new manifest only for a new seed.
The importer verifies the stage, seed, target and measurement before committing.
Duplicates and older observations leave the current readings in place.
Clarity uses existing Durable Object alarms, with one provider call per
configured project every three days. Bind each staging Clarity token in the
Worker. Browser application writes stay disabled.

The GitHub workflow uses the `fleet-staging` environment. Set the repository
variable `FLEET_STAGING_COLLECTIONS=enabled` when the stage is ready. Configure `FLEET_STAGE_ID` and `FLEET_STAGING_COLLECTOR_ORIGIN` as environment variables.
Enable repository variables `FLEET_STAGING_DOMAINS` and `FLEET_STAGING_SEARCH`
independently once their providers are ready. Lighthouse runs when the master
flag is enabled unless `FLEET_STAGING_PERFORMANCE=disabled`. Domain Rating needs
`FLEET_STAGING_AHREFS_PUBLIC_API_KEY` as an environment secret.
The Google lane uses `FLEET_STAGING_GOOGLE_WIF_PROVIDER`,
`FLEET_STAGING_GOOGLE_SERVICE_ACCOUNT`, and `FLEET_STAGING_GOOGLE_QUOTA_PROJECT`.
Restrict that identity federation to this repository's default branch and
staging environment using the repository ID, the `ref` claim and the
`environment` claim. Grant the federation principal Workload Identity User on
the service account. Enable the Search Console API on the quota project, grant
the service account Service Usage Consumer there, and give it read access to
the measured Search Console properties.

Domain Rating and Search Console collect daily. PSI Swarm collects weekly on a
GitHub-hosted Ubuntu runner with five valid samples per preset. Staging records
the runner image and Chrome and Lighthouse versions alongside the measurements.
The pull request canary uses the loopback fixture and requires neither owner
data nor cloud credentials. The stage retains its last accepted readings when
collection or publication fails.

## Production seed and activation

Use a fresh `production-…` owner-store identity, private hostname, Access audience,
DO namespaces and private buckets for production. Freeze native writers and take
fresh snapshots and evidence at the final watermark; use
`prepare-staging-seed.mjs --production <identity>` with the same other inputs as
above and `--watermark final-<ISO timestamp>`. Upload the private result to
`production-seeds/<digest>.json`. Configure `OWNER_STORE_ID`,
`SITE_HEALTH_PRODUCTION_SEED_DIGEST`, and `SITE_HEALTH_WRITER_ROLE=production-standby`.
The scheduled handler verifies the seed and publishes runtime revision 1. Verify
owner reads and rejected mutations against the standby deployment.

Prepare a reviewed private policy JSON with `collectors` entries for `clarity`,
`usage`, and `provider-revenue` as applicable (each requires explicit boolean
`enabled` and `schedule` values), and a boolean `externalCollectors`. Omitted
families remain disabled. Use
`node scripts/prepare-production-activation.mjs --seed <file> --policy <file> --output <file>`.
Upload the private result to `production-activations/<digest>.json`. Set
`SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST` and `SITE_HEALTH_WRITER_ROLE=active`,
then run the scheduled handler. A matching activation verifies the seed,
identity, source revision, final watermark and runtime revision before permitting
owner mutations or the explicit HTTP collector policy. An absent, mismatched or
unverified activation keeps mutations and scheduled collectors disabled.

For external collectors, configure `SITE_HEALTH_PRODUCTION_COLLECTIONS=1` as well
as `externalCollectors: true` in the activation policy. Production manifests
and observations use distinct production formats, seed digest and identity.
Use separate private targets and exchange buckets. The production importer
rejects staging feeds. Lighthouse has an isolated production workflow; other
production acquisition workflows and live provider qualification remain separate work.

## Lighthouse machine exchange

The two exact endpoints are `GET /_internal/fleet-collectors/performance/targets`
and `POST /_internal/fleet-collectors/performance/observations`. Configure Access
path exemptions for precisely those two paths on the corresponding private owner
hostname so the Worker receives GitHub's signed assertion. The rest of the private
site retains its owner Access policy. Worker authentication verifies the exact
hostname, configured collector role, GitHub issuer and signing keys, method-specific
audience, immutable repository and owner IDs, main branch, environment, workflow,
GitHub-hosted runner, event type and token times. The audience is the exact HTTPS
origin plus endpoint path and `#GET` or `#POST`. Tokens cannot be used for owner
routes, another hostname, stage, workflow or method.

The staging `fleet-staging-collectors.yml` Lighthouse lane needs the environment
variable `FLEET_STAGING_COLLECTOR_ORIGIN`. The production `fleet-production-performance.yml`
workflow uses environment `fleet-production`, variables `FLEET_PRODUCTION_OWNER_ID`
and `FLEET_PRODUCTION_COLLECTOR_ORIGIN`, and repository variable
`FLEET_PRODUCTION_COLLECTIONS=enabled`. Each variable must target the corresponding
verified environment. Configure environment branch restrictions for `main`.
No long-lived R2 credential is needed for Lighthouse. Production remains gated by
the activation policy and production collection opt-in. Returned targets contain
only public Lighthouse URLs and project IDs; submitted documents are bounded,
validated and written conditionally at the verified seed's performance key.
The existing cron imports accepted measurements; retries preserve the last
accepted dashboard readings.

Staging and production Domain Rating and Search Console use the same exact family/method OIDC
contract at `/_internal/fleet-collectors/domains/targets` and
`/_internal/fleet-collectors/search/targets`, with matching
`observations` POST paths. `fleet-production-domain-rating.yml` and `fleet-production-search-console.yml`
are separately restricted to `fleet-production` and the default branch. Staging uses
`fleet-staging-domain-rating.yml` and `fleet-staging-search-console.yml`, each
with an independently pinned workflow identity and `fleet-staging` environment. Exempt only these exact paths from
Access so the application can verify signed GitHub assertions. Independently
set repository variables `FLEET_PRODUCTION_DOMAINS=enabled` and
`FLEET_PRODUCTION_SEARCH=enabled` after qualifying each lane. The domains job
needs `FLEET_PRODUCTION_AHREFS_PUBLIC_API_KEY` as an environment secret. Search
always needs `FLEET_PRODUCTION_GOOGLE_QUOTA_PROJECT`. Its default
`FLEET_PRODUCTION_GOOGLE_AUTH_MODE=wif` uses environment variables
`FLEET_PRODUCTION_GOOGLE_WIF_PROVIDER` and `FLEET_PRODUCTION_GOOGLE_SERVICE_ACCOUNT`.

The explicitly selected `FLEET_PRODUCTION_GOOGLE_AUTH_MODE=oauth` instead uses
protected production environment secrets
`FLEET_PRODUCTION_GOOGLE_OAUTH_CLIENT_ID`, `FLEET_PRODUCTION_GOOGLE_OAUTH_CLIENT_SECRET`
and `FLEET_PRODUCTION_GOOGLE_OAUTH_REFRESH_TOKEN` from owner-only consent to
`https://www.googleapis.com/auth/webmasters.readonly`. The runner exchanges the
refresh token directly at Google's fixed token endpoint and passes the access
token only to the existing read-only collector process, with no credentials file
or workflow output. The refresh requests the read-only scope and requires that exact returned scope. Failed OAuth does not
fall back to federation, and the existing GitHub OIDC publication remains required.

Restrict Google federation to the immutable repository ID, main branch and
production environment; grant read-only Search Console property access and
quota project usage. Map `google.subject=assertion.sub` and attributes for
`repository_id`, `repository_owner_id`, `ref`, `environment`, and `workflow_ref`
from their corresponding GitHub assertions. The Google provider condition must
also bind its exact Search workflow ref (different from Lighthouse and Domain
Rating):

```
assertion.repository_id == '1306418865' &&
assertion.repository_owner_id == '305889503' &&
assertion.ref == 'refs/heads/main' &&
assertion.environment == 'fleet-production' &&
assertion.workflow_ref == 'sass-maker/app-health/.github/workflows/fleet-production-search-console.yml@refs/heads/main' &&
assertion.runner_environment == 'github-hosted' &&
assertion.event_name in ['schedule','workflow_dispatch']
```

The dedicated staging provider uses `fleet-staging` and
`sass-maker/app-health/.github/workflows/fleet-staging-search-console.yml@refs/heads/main`.
During qualification, verify that the counterpart environment, Lighthouse and
Domain Rating workflows and pull-request refs are each denied Google federation,
even if a token has the same audience. No R2 S3 credentials enter these jobs.


## Private browser workspace synchronization

The production owner origin provides exact same-origin GET and PUT routes
at `/v1/owner-workspaces/scoreboard` and `/v1/owner-workspaces/app-store` (also under
`/api/dashboard`). Both require the owner Access assertion and verified production
seed identity. The standby preview can read and export saved documents. PUT
requires an activated writer in addition to the ordinary exact Origin and JSON
checks. Documents use the existing client workspace validators, a 16 MiB encoded
bound, revision-based conditional R2 writes and private identity-specific keys.
Conflicts keep the current saved cloud document and expose the unsaved change for
backup/reconciliation. The active origin hydrates the cloud workspace after reload
or on another device, with browser cache used only for recovery. Local and staging
origins continue using the existing IndexedDB stores. Import the old origin's JSON
backups using each workspace's existing backup UI once active; private data never
belongs in the repository or static web assets.

## Hosted App Store research cadence

The hosted project-level automatic collection checkbox persists explicit cloud consent separately from the legacy open-browser preference. The 24/72/168-hour cadence persists in the owner workspace. The production cron checks opted-in
projects hourly and a private AppStore Durable Object alarm processes one cell
at a time. Backup imports cannot enable hosted collection, and current owner opt-outs survive restoration. Local workspaces retain the open-browser collector; hosted browser
views can still collect manually. Neither lane calls AI for automatic research.

The hosted routine uses the ordinary 15-minute public search cache and shared
Apple pacing allowance (18 requests per minute with 3.334 seconds between
reservations). Its durable daily processing cap is 1,200 cell attempts including
retries/cache hits and its conditional workspace mutation cap is 2,420 attempts.
A 60-cell matrix is the existing ceiling. A pending run resumes from its
checkpoint after eviction, quota wait or conflict. Provider cooldowns are bounded to one day; local pacing deferrals do not consume provider retries. If a scheduler mutation cannot fit the existing backup or cloud envelope, collection pauses until the owner saves a changed workspace. The owner's latest opt-in,
search settings and manual run timestamp are rechecked before publication;
workspace compare-and-swap preserves other edits. A disabled or removed project
cannot be recreated by an automatic capture. An empty or disabled workspace
results in zero provider calls. Standby and staging do not run this scheduler.

## Public technical SEO audit

A verified seed may declare `collectorTargets["seo-audit"]`, the canonical
public-metric homepage targets independent of previously observed audit results.
Each target must match the current project policy and exact primary HTTPS domain.
Existing seeds lacking this list remain readable with retained audit evidence.

`fleet-staging-seo-audit.yml` and `fleet-production-seo-audit.yml` use distinct
GitHub OIDC workflow identities and independent repository enable variables
`FLEET_STAGING_SEO_AUDIT` and `FLEET_PRODUCTION_SEO_AUDIT`. The stage master
flag remains required. Configure exact `/_internal/fleet-collectors/seo-audit/targets`
and `/observations` counterparts using the verified owner hostname. No provider
secret is required. The runner checks out the reviewed shared SEO shell and parser
at a pinned SaaS Maker revision. Its transport allows only the declared HTTPS
hostname and www alias, pins public IPv4 resolution, refuses foreign redirects
and limits each request, response and total requests per target. The collector
measures at most four targets concurrently and publishes bounded counts,
check identifiers, reachability and the observed time. Raw HTML is never uploaded.

## Public sitemap inventory

The independent weekly staging and production workflows use GitHub OIDC on exact
`/sitemap-inventory/targets`, `/sitemap-inventory/artifacts` and
`/sitemap-inventory/observations` suffixes of `/_internal/fleet-collectors`.
Enable the respective `FLEET_STAGING_SITEMAP_INVENTORY` or
`FLEET_PRODUCTION_SITEMAP_INVENTORY` repository variable. The staging master
switch also applies. Seed policy includes exact project/surface pairs. No
provider token is required. A nonempty independently captured sitemap target policy
is required before enabling the lane. The collector limits each target to 40 sitemap
documents, 100,000 URLs, 16 MiB cumulative response bytes and three minutes,
using pinned public HTTPS addresses on the canonical host.

Only complete scoped URL sets are published. The digest-addressed private R2
artifact excludes collection time, so unchanged sets reuse the same object.
Each target can reserve at most three 16 MiB artifacts, including the current,
previous and pending generations. The registry reserves capacity before writes,
protects accepted and in-flight references, and reclaims obsolete generations
under a server-time two-hour lease and serialized exchange/retirement. The latest
accepted exchange and both imported generations remain protected even after a
lease expires. Interrupted reservations can be reclaimed safely; capacity
exhaustion preserves current evidence and fails the new collection. At 28 current targets this bounds inventory artifacts to 1,344 MiB
per isolated owner identity. The bounded latest summary feed carries attempt
and observed timestamps. The Search surface shows current inventory separately
from historical Google Page Indexing and URL Inspection cohorts. Authenticated
Google inspection follow-up requires its own qualified provider collector.

## Production committed UI source evidence

The weekly `fleet-production-ui-source.yml` workflow is enabled by
`FLEET_PRODUCTION_UI_SOURCE=enabled` as a repository-level variable. The job runs
in the protected production environment.
Its exact GitHub OIDC identity can access only the GET `ui-source/targets` and
POST `ui-source/observations` suffixes of `/_internal/fleet-collectors`. Configure
those exact machine paths independently of owner browser authentication. The
source revision in the upload must match the signed workflow commit.

Set `SITE_HEALTH_PRODUCTION_UI_TARGETS_DIGEST` to the canonical SHA-256 of the
owner-qualified `app-health.production-ui-source-targets.v1` document and place
that document in `COLLECTOR_TARGETS` at
`collectors/<production identity>/<seed digest>/ui-source-targets-<digest>.json`.
It binds to the active seed's catalog revision, exact active project identities,
public GitHub repository URLs, independently verified immutable repository IDs,
source prefixes and exclusions, and the pinned shared source scanner revision.
The document is private operational evidence. A changed policy receives a new
digest and exchange key. Existing production seed data does not need replacement.

The runner verifies current public visibility and identity using GitHub metadata,
then clones committed main source anonymously without checking out or executing
consumer repositories. It uses four concurrent scans, a 512 MiB per repository
and 3 GiB aggregate metadata size budget, bounded subprocess time and output, and
one weekly run. The exact App Health workflow commit is measured using the
existing page-source audit and pinned parser. No provider keys or metered models
are required. Uploads are limited to 512 KiB, and merged exchange and durable state to
1,100,000 bytes. The exchange keeps the latest attempt and latest qualified
per-project evidence, with an independent retained page audit. Failures retain
previous values and their dates with explicit stale status. Measurements describe
source call sites; runtime visual coverage remains a separate observation.

## Historical migration archives

The verified production import can expose the two immutable, private migration
archives through the owner-authenticated Review & backup menu. Set
`SITE_HEALTH_HISTORICAL_ARCHIVE_SHA256` and `SITE_HEALTH_SITEMAP_ARCHIVE_SHA256`
to the actual read-back digests. The exact archive keys are
`migration/2026-12-18/historical-evidence-<sha256>.tar.gz` and
`migration/2026-12-18/current-sitemap-inventory-<sha256>.tar.gz`.
Each download requires owner authentication and a matched production seed,
including read-only standby. The Worker verifies the digest and the 16 MiB
object bound before returning private, no-store attachment bytes. These are
migration snapshots; scheduled collector evidence is refreshed independently.

## Cutover and recovery sequence

1. Finish every coverage gap above, required independent review and runtime tests.
   Keep the current owner service working throughout preparation.
2. Provision owner-only Access and attributed private Worker/DO/R2 resources.
   Verify no public asset, `workers.dev`, preview or R2 bypass.
3. Build all existing pages from one complete private canonical catalog snapshot;
   retain its hash/source revision. Never deploy a CI synthetic project catalog.
4. Pause all old writers/schedulers for a final watermark. Export all three stores,
   evidence/policy/PSI manifests and owner-operated browser backups. Record one
   authoritative writer and preserve the old service as read-only recovery.
5. Import into isolated staging object identities. Verify all table counts,
   schemas, digests, rowids, sequences, metadata, brand history, growth revisions,
   allowances, timestamps, R2 artifacts and replay. Retry interrupted import
   idempotently. A partial three-store import must never become authoritative.
6. Qualify every route/page/collector and self-service browser import on the new
   origin. Transfer browser-private drafts only through the existing browser UI.
   Cloud credentials require explicit bindings; never copy Keychain or ADC files.
7. Switch traffic and start exactly one scheduler/writer set only after parity.
   Confirm saved writes survive restart and each refresh publishes fresh evidence.
8. After cloud writes, rollback requires exporting/reconciling those writes and
   browser-origin changes at a new watermark. Reopening stale local databases is
   not recovery. Keep both versioned source and data recovery paths until verified.

API semantics: [DO SQLite](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/),
[Worker-first assets](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/),
[Access JWTs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).


## Hosted community and website evidence

Set `SITE_HEALTH_PRODUCTION_BRAND_COLLECTIONS=1` only on the verified active
production owner runtime. Existing daily/weekly brand profile schedule settings
are retained. Only active canonical catalog projects are eligible, and weekly
work opens on UTC Mondays using the native cadence. Owners can collect evidence
manually using the existing private project brand routes. The Durable Object
runs one project scope at a time, with at most one retry after interrupted work;
owned interrupted source runs are recorded as errors and historical observations
remain available. Disabling a schedule or changing the profile prevents an
in-flight scheduled response from publishing obsolete findings.

The HTTP adapter accepts only the fixed public Hacker News, Reddit and Reddit
Insights snapshot routes, plus the project's approved canonical HTTPS website
surface, including only catalog-declared secondary origins. It allows at most two reauthorized website redirects and refuses community redirects, credentials, IP literals, private hostnames, unrelated hosts and queries outside
the approved website. Deployed global fetch also enforces [Cloudflare outbound IP protections](https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections). Each collection uses at most 16 requests, 10 seconds and
2 MB per response, with no provider retries or authenticated consumer sessions.
Unavailable sources produce explicit failures and retain prior evidence. The
private brand interface continues to show saved findings and owner edits.

Bind `FREE_AI` to the same-account `free-ai-gateway` Worker named entrypoint
`AppHealthGateway` to enable API model checks and owner-requested community
brief drafting. This binding accepts only App Health model-auto chat requests;
no custom endpoint or API key is forwarded. Saved prompts retain their original
daily or weekly cadence (maximum 16 prompts per project run), and drafts retain
the existing evidence/affiliation checks. A private daily budget reserves before
each model request (200 calls/day) and honors a provider cooldown; a missing
binding or unavailable allowance records no new model measurement. Drafts are
editable private suggestions and no posting endpoint is added.

## Private Fleet owner MCP reader

The named `FleetOwnerMcp` Worker entrypoint is available only over a named
service binding from SaaS Maker's explicitly enabled Fleet owner gateway. Its
`handle(Request)` method accepts the exact `https://mcp.sassmaker.com/fleet-owner/mcp`
POST JSON-RPC resource and independently validates the original Auth0 owner
bearer. Configure `AUTH0_ISSUER` and `AUTH0_OWNER_USER_ID` to match the gateway.
The issuer, RS256 signature, exact owner subject, audience, lifetime and
delegated `fleet-owner.read` scope are required; additional scopes are limited
to the standard identity scopes. Permission claims do not substitute for scope.

Only the four existing read tools are exposed: bounded readiness list/lookup,
project collections and Domain Rating outcomes. The same allowlisted projections,
argument validation and result sanitization are used by the local MCP operator.
The reader requires the active independently seeded production owner identity;
it uses retained evidence and non-persisting projection reads, with no provider
collection or mutation. Each request is bounded to 256 KB, a 10-second deadline,
at most 50 rows, and a 1 MB response. The default public Worker fetch route is unchanged.
The binding and gateway must be configured and independently qualified before
the hosted MCP becomes available to the owner.

### Hosted campaign evidence and weekly reviews

`SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST` enables daily reconciliation of the
seed-qualified owner-approved campaign receipt manifest in `COLLECTOR_TARGETS`.
Only exact previously approved public artifact URLs are fetched (60 maximum,
four concurrent, six seconds and 256 KB each, no redirects or publication).
An exact approved Hugging Face public collection blocked by HTML authentication
or rate limits may receive one additional anonymous request to its official
collection metadata endpoint. A Medium article blocked with HTTP 403 or 429
may use its [official author RSS feed](https://help.medium.com/hc/en-us/articles/214874118-Using-RSS-feeds-of-profiles-publications-and-topics),
shared once per approved author per attempt. The canonical serialized published permalink,
article GUID, title, creator and complete timezone-qualified publication timestamp must qualify.
A canonical Substack Note uses one daily anonymous request to the provider's
[official external Note embed](https://support.substack.com/hc/en-us/articles/25665267911572-How-do-I-embed-Substack-posts-or-notes-on-a-website)
for its exact numeric note ID. The HTML5 identity parser requires matching embed
metadata and permalink anchors in a single outer Note container and excludes
hidden, inert, template or inline-styled identity paths. The interactive Note
page is skipped. The result reports the actual embed HTTP status and bounded
failure reason, with the previous qualified HTML receipt separately retained.
Current embed evidence is reused unchanged within 24 hours; an interrupted or
changed-manifest cycle defers uncertain Notes until a full day has elapsed.
A due Note pass preserves the other provider receipts and their original timestamps
when an early prefill moved the full campaign cycle. An embed denial ends the Note check for the day. All provider requests use the
same six-second and 256 KB bounds and follow no redirects.
At most 120 requests per 60-target attempt and 240 across a cycle with its
single allowed interrupted-attempt retry; at most four concurrent requests.
Provider metadata, RSS and embed qualification are distinct publication
receipts and supply no canonical URL, backlink or indexability proof.
The private evidence-status route shows the latest receipt outcomes and retains
last verified evidence on provider failure. Owner prefill queues a refresh,
with a fifteen-minute minimum interval; interrupted cycles allow one retry.

`SITE_HEALTH_PRODUCTION_WEEKLY_IMPORT_DIGEST` identifies a seed-qualified
immutable historical report manifest in `EVIDENCE`. Each original report is
verified by exact byte digest when read. The hosted projection refreshes at
most hourly on the same ISO Monday comparison window; current and imported
reports are separately retained. Existing readiness scores and the prior-week
baseline stay intact. The private `GET /v1/weekly-review` route returns the
latest report, or a specific ISO Monday via `?week=YYYY-MM-DD`. Each hosted
report is bounded to 8 MiB with one current R2 object per week.

The optional `FREE_AI` service binding must name `AppHealthGateway` on the
existing Free AI Worker, with no API key or alternate endpoint. Hosted checks
respect saved project schedules, use the existing model panel and private
community draft routes, and reserve up to 200 model calls per UTC day through
the private budget. A missing binding or quota cooldown preserves evidence and
leaves the acquisition unavailable. The dashboard's readiness projection uses
only typed API-panel aggregates, separate from consumer-assistant evidence.

Direct Reddit API reads are disabled in hosted collection until approved OAuth
access is available, including Reddit campaign proof checks. Dated public Reddit Insights snapshots remain eligible;
missing community rules are explicit and draft review stays private.

Website collection may follow at most two HTTPS redirects; each destination is
reauthorized against the exact canonical website or a catalog-declared owned
secondary origin and path. Community source redirects remain disabled.

### Fixed URL indexing follow-ups

Production owner enrollment uses `/v1/index-followups` (GET summaries, optionally
`?id=...`, POST one fixed cohort) and the Search indexing detail form when current
qualified sitemap evidence is available. Each 1–50 URL sample requires exact
current sitemap artifact membership, a covering recent Google property and a
40-character source commit. The baseline uses actual authorized Google URL
Inspection results; the two original fixed windows begin three and seven days
after its completion. Unavailable, missed and interrupted results retain history.

Before enabling, add the following four exact machine paths to the existing signed collector Cloudflare Access exemptions:
`/_internal/fleet-collectors/index-followups/due`,
`/_internal/fleet-collectors/index-followups/admit-surface`,
`/_internal/fleet-collectors/index-followups/reserve` and
`/_internal/fleet-collectors/index-followups/observations`. Preserve the existing signed collector exemptions, including the daily Search Console targets and observations routes. Keep owner-facing APIs and all routes outside those exact machine exemptions behind owner Access. Verify unsigned requests fail and
the exact production Search Console workflow can reach all four signed routes.
Enable `SITE_HEALTH_PRODUCTION_INDEX_FOLLOWUPS=1` in the owner Worker and set
the repository-level GitHub variable `FLEET_PRODUCTION_INDEX_FOLLOWUPS=enabled`
(the schedule must evaluate it before the protected environment starts) only
after qualifying that runtime and its existing Search Console credentials.
The same existing Search Console workflow checks due cohorts every six hours,
using only its exact GitHub OIDC identity. It collects daily surface analytics
on the original cadence, including partial daily publications independently of due cohorts.
A new enrollment requires at least seven hours of remaining inventory qualification. Existing IDs
return their actual retained state; select a new cohort ID to measure a new sample. Before a Google inspection, private durable storage
reserves its attempt and shared conservative LA-calendar-day allowance. A run
is bounded to 100 fixed URL inspections; each property is bounded to 1,800
reserved inspections including the worst-case ordinary surface inspection
allowance. Results are tied to the reservation and current scope before
publication. No expired historical cohort is replayed.

### Owner-qualified GEO Observatory batches and legacy evidence

The existing GEO Observatory root-query policy is pinned in the private evidence bucket by
`SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST`. The object key is
`geo-policy/<production-owner-id>/<production-seed-digest>/<policy-digest>.json`.
Its canonical digest, exact production seed identity, current product domains and four active queries per root
must qualify before use. The previous raw GEO ledger and frozen AI-awareness configuration are stored separately.
Configure `SITE_HEALTH_LEGACY_AWARENESS_ARCHIVE_SHA256` for the existing private owner archive download
at `/v1/owner-archives/legacy-awareness`.

After separately running live organic web searches for the exact policy queries, submit the complete current
root panel to owner-authenticated `POST /v1/geo-observatory` (same origin, JSON):
`{format:"app-health.geo-root-batch.v1",policyDigest,date,observations}`. Each observation has
`date,product,qid,query,source:"web-search",class,top,notes`, with the existing A/B/C rubric and exact
configured query text. Submit today or yesterday UTC; every root query must appear exactly once.
The response records the immutable private batch digest. Exact retry is idempotent, conflicting dates are denied,
and an interrupted upload can resume only from the same reserved batch. Finish any pending batch before changing the pinned policy.
A batch is limited to 512 KiB and the append-only index to 520 accepted dates; accepted raw evidence remains private and immutable. The latest complete panel is projected
into the existing GEO and readiness views; prior observations and unmeasured legacy panels retain their own dates.
Owner `GET /v1/geo-observatory` returns the current policy and accepted batch index;
`GET /v1/geo-observatory?date=YYYY-MM-DD` returns the exact qualified evidence recorded for that date.
This import records an explicitly observed organic-search panel. It does not schedule external searches or
substitute brand API model checks for the historical consumer-assistant AI-awareness panel.

### Hosted account spend analytics

Add `"analytics": { "binding": "ANALYTICS_SQL" }` to the private production
Worker configuration using Wrangler 4.145.0 or later. This is Cloudflare's
native read-only Analytics SQL binding, scoped to the Worker's own account.
It requires no new credentials or storage resources. Leave staging unbound.

The active production writer admits at most one attempt per UTC day, before
issuing two fixed account-wide queries for daily Workers invocations/CPU and
D1 row reads/writes. The first run requests the current UTC month; later runs
refresh the last partial day onward. Both responses must contain each
completed requested day in order (up to 31 days), so expired source retention
or missing days cannot silently shrink the reported monthly estimate. The
open UTC day is included only if both sources report it; otherwise the estimate
ends at yesterday and exposes that coverage end. The existing
hourly trigger initiates the first due attempt. The authenticated owner may
also request `POST /v1/spend/refresh` using the same writer and same-origin
JSON boundary and daily reservation. Reads of `/v1/spend` issue no SQL
analytics requests, and failed or interrupted attempts wait until the next
UTC day. Durable metadata retains daily observations, the latest attempt, the
last good result and the previous month's last observation. The immutable
imported spend evidence remains available as historical evidence in the seed.

The returned sampled usage, limits, and estimated covered Workers/D1 row
charges use standard Workers Paid rates. The estimates exclude storage, R2,
Durable Objects, Vectorize, other products, tax and credits. The binding does
not supply billing invoices or Turso usage. Those monetary values remain
unknown. A failed run identifies retained readings as stale, and a new
calendar month suppresses the previous month's estimate until collected.

### Fleet Social usage aggregate

When the exact current Fleet Social project is in a production usage batch, bind
`FLEET_SOCIAL_USAGE` to the provider's private named `FleetSocialUsageAggregate` entrypoint.
The collector calls its no-argument read once with a ten-second deadline. The response must identify
the existing `fleet-social.aggregate-ledger` source, a current exact rolling 30-day window, and
qualified compact account and workflow event totals. The canonical ledger row replaces the redundant
browser report for that project; other browser aggregates continue on their existing cadence.
An absent binding, unavailable source, missing retained evidence or invalid response retains prior
history and does not synthesize a zero count. The measurement remains a workflow-account proxy,
not qualified human adoption. There is no public route or new external provider request.

### Approved native and private workflow usage

Bind `APP_HEALTH_NATIVE_USAGE` to the App Health core Worker's named
`FleetNativeUsageAggregate` entrypoint, and `FLEET_MAIL_USAGE` to Fleet Mail's
named `FleetMailUsageAggregate` entrypoint in the active production owner Worker.
Each configured current product uses one no-argument aggregate read per existing
usage collection with a ten-second deadline. The native provider checks the
fixed production owner, DaddyRad's catalog membership and native applicability
before and after one grouped 30-day native-session query. It returns unknown
when the source is sampled, unavailable or contains no retained sessions. Fleet
Mail reports selected commands in 30 UTC dates, including the current partial
day, and distinguishes web and MCP commands on its single owner account. Mail
contents, recipients and identities are excluded. Neither source treats
commands or sessions as human adoption. These private service bindings require
no credentials or new resources and replace the corresponding browser proxy
only after a production aggregate collection is attempted.

### Scheduled independent-index GEO

The weekly `fleet-production-geo.yml` lane searches the exact 44 queries in the
pinned production root policy using one explicitly selected search provider.
Set the active owner Worker's `SITE_HEALTH_PRODUCTION_GEO_PROVIDER=tavily-search-v3`
to select the current Tavily Search qualification policy. The original
`tavily-search` and `tavily-search-v2` series remain independently readable. Without this setting the legacy FreeSerp Global runner
remains available. Tavily uses the protected `fleet-production` GitHub environment
secret `TAVILY_API_KEY` only in the provider query step. It issues `fast` search
(1 credit, excludes synthesized entity records), with 10 results, English
preference, `auto_parameters=false`, no answers or images. Initial searches
omit raw content. An insufficiently relevant category or problem query can use
one same-query, same-top-ten fast retry requesting raw text. The retry limits
the response to 2 MiB and evaluates nearby text within the first 12,000
characters of each result without retaining it. Morphology and equivalent
discovery/planning terms qualify relevance; generic intent modifiers alone
do not establish relevance. A verified owned domain or approved canonical
listing is positive rank evidence even if other results are irrelevant. A
measured absence still requires at least two plausible results. At most
88 requests per weekly panel and at most 440 credits in a five-run month at the
documented one credit per request. Any received response with an absent or unexpected
charge stops the run immediately. The dedicated free Researcher plan and 600-credit key cap prevent paid usage. Tavily's exact
response digest and redacted ranked URLs, score and derived relevance are stored;
underlying page capture dates are unavailable. No returned snippets or raw text
are retained. The v2 evidence records whether raw content was requested. V3 retains this evidence and can qualify
one otherwise insufficient exact-domain result as B when the sole plausible
GitHub repository URL is provably the current public repository under its old
name. Two unauthenticated public GitHub API lookups at most per exact-domain
query (22 for the whole panel) verify the permanent repository-ID redirect
and the matching canonical repository ID. The original Tavily URL and rank
remain unchanged and the repository ID and canonical response digest are
retained. Lookup failure or mismatched identity remains unmeasured. No extra
Tavily credits or other paid service are required.

FreeSerp retains its prior provider-specific capture timestamps, digests and
ranks in its original immutable index. Tavily establishes a distinct baseline;
retained FreeSerp, original Tavily, Tavily v2 and owner-qualified web-search (Codex) panels keep their own
source, dates and links. A selected provider without a qualified batch has pending
or unavailable current coverage with prior panels separately labeled. A provider
change never rewrites previous evidence.

Enable `FLEET_PRODUCTION_GEO=enabled` for the production workflow and
`SITE_HEALTH_PRODUCTION_GEO_COLLECTIONS=1` on the active production owner Worker.
The exact machine paths `/_internal/fleet-collectors/geo/targets` and
`/_internal/fleet-collectors/geo/observations` require the existing
endpoint/method-specific GitHub OIDC verification and exact workflow identity.
Only the current verified production seed and root policy may admit a run, once
per UTC week per selected qualification series. A qualification version transition can create a separate baseline in the week
of an earlier batch; each series is immutable and never overwrites another. The same 600-credit key cap protects the transition. The runner limits each query to ten results and two attempts,
at least one second between requests and 31 seconds before a retry. A rate limit stops the run immediately; two consecutive provider errors across the entire query sequence also pause the remaining queries, which carry zero attempts. An
unavailable or insufficiently plausible result remains unmeasured; partial
panels expose coverage but no complete-panel percentage. Provider failure never
silently substitutes the Main index or the previous search source. A denied retry reports failure when the weekly admission has no qualified publication.

Owner `GET /v1/geo-observatory/provider` lists the selected provider receipts; `?source=freeserp-global` reads retained FreeSerp history. Adding `source=tavily-search`, `source=tavily-search-v2`, or `source=tavily-search-v3` to a dated request selects the corresponding Tavily series; existing date-only links continue to read FreeSerp;
`GET /v1/geo-observatory/provider?date=YYYY-MM-DD` reads the immutable exact
provider evidence. An optional seed digest addresses data in this same owner store; production reseeding follows the fresh-identity procedure above, which preserves earlier evidence under its original identity. The original owner-qualified web-search import and its
dated readback remain separate. A provider batch cannot rewrite them.
