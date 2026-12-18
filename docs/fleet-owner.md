# App Health Fleet workspace

The local Fleet workspace preserves the former Site Health dashboard and collector
runtime from `sass-maker/site-health@e2d528fc86e3dfa4fa69e64262317d0585e8aa5b`.
It retains the established routes, loopback ports and browser storage names.
Its dependency lockfiles and MIT notice stay with the source under
`local/fleet-owner`. The private owner Worker is built from that package and
operates separately from the public App Health analytics service.

## Local setup

Use Node 24.10 or newer in the Node 24 release line and the checkout's locked pnpm version. In a managed writer, install
`local/fleet-owner`, `local/fleet-owner/apps/web`, and
`local/fleet-owner/apps/backend/packages/ai-visibility` through
`fleet-workspace install --repo <directory>`. Keep these installs independent.
Set `APP_HEALTH_FLEET_ROOT` to the actual Fleet directory when running from a
managed worktree. The normal Fleet checkout finds its sibling projects by default.

The owner catalog belongs under `local/fleet-owner/catalog/projects.json`,
with generated policies and data beside the backend. Preserve the existing
founder-control state directory and browser origin during a production-local
cutover. Retain a transaction-consistent copy of each SQLite database,
collector history and both existing owner evidence trees before reconciling.
The local Fleet runtime owns that state directory until an explicit final
freeze and verified private production activation. Retain the local copy for
reconciled recovery after the final cutover.

Start `pnpm fleet:owner` and open `http://127.0.0.1:4321/readiness`.
If an old service owns the ports, the command exits before starting or
refreshing either service. On macOS the existing signed owner host workflow is
available through the nested `owner:service` command. Its bundle identifier and
LaunchAgent label preserve the existing macOS consent identity and supervisor
handoff.

For a parallel acceptance check use `pnpm fleet:owner --preview` with three
independent database copies specified through `DASHBOARD_DB`,
`SITE_HEALTH_BRAND_EVIDENCE_DB` and `SITE_HEALTH_APP_STORE_DB`. Preview uses
ports 14321 and 14287. It serves read-only dashboard routes with no scheduled
collection, gateway credential resolution or startup prefill.

## Hosted metrics

In hosted App Health, open **Catalog sync → Automatic catalog updates** and
select **Enable Fleet metrics sync** for the connected Mac. An existing catalog
publisher needs the current build to send metrics. Build with
`pnpm catalog:publisher:build` and run
`node dist/catalog-publisher/catalog-publisher.mjs install` from the paired Mac to
refresh its installed service. Restart the local App Health dashboard after
upgrading App Health. Refresh the local catalog with SaaS Maker’s
`pnpm catalog:sync` so the generated registry carries its canonical revision.
The existing pairing is reused.

The current publisher sends a
validated snapshot about every 15 minutes while the local dashboard is running.
The last accepted snapshot stays available while the Mac sleeps or collection
is unavailable. A scheduled check can take up to 15 minutes after enabling
sync. For an immediate check, run the installed publisher with the `run`
command. Keep the
publisher installed for the same local catalog and workspace.

For a manual refresh, export from the running local dashboard with
`pnpm fleet:export-metrics <new-json-path-under-~/.fleet>`. In hosted App Health,
open **Operations → Fleet metrics** to import that file as the workspace account
owner. The hosted snapshot stores fixed Domain Rating, desktop and mobile PSI
and LCP, and Search Console measures whose observation and source window can be
verified. It keeps only the latest accepted snapshot for the selected workspace.
Project IDs must belong to the workspace’s current catalog.

The local estate remains the source for readiness, notes, raw provider reports,
browser state, collector inputs and history. The sync file has only aggregate
values, stable project IDs and their observation dates, reporting windows and
freshness. Normal production analytics and probes continue independently.

## Private owner production workspace

The full Fleet dashboard has an isolated Cloudflare owner hosting path. A fresh
production identity uses its own three Durable Object databases, private evidence,
collector exchange buckets and owner-only Access audience. A verified final
snapshot imports native history and evidence at the recorded watermark before any
owner write is allowed. Activation is a separate content-addressed operation,
pinned to that production identity, source and runtime revision. See the
[hosted owner runtime guide](../local/fleet-owner/apps/backend/cloudflare/README.md)
for the preparation, verification and rollback procedure.

After activation, the private readiness and App Store research workspaces use
revision-checked cloud saves. The production UI can reopen the saved workspace on
another device with the same owner authorization. Local and staging addresses
retain their own browser storage and explicit backup export/import. Existing
browser backups can be imported into production through the workspace UI; a
separate browser copy remains available for recovery. An unavailable sync or
conflicting revision requires reconciliation before retrying a save.

Hosted qualification depends on the configured provider lanes. Clarity, usage
and provider revenue have durable HTTP collection support. Domain Rating, Search
Console and Lighthouse use bounded target and observation exchange contracts with
isolated credentials and identities. The hosted workflows use exact per-family GitHub OIDC. Actual measurements require the corresponding active environment and
provider qualification. Technical SEO has a bounded public-probe workflow. Public sitemap inventory has a separate bounded credentialless workflow; historical Google inspection denominators are retained. Production UI Library coverage can collect committed public repository source and App Health page-source evidence weekly using a verified owner-private target policy. Native-only signals, authenticated fixed indexing follow-up and manual consumer-assistant inputs have remaining acquisition gaps. Verified production can refresh current-project community and website evidence on saved schedules or owner request, retaining previous observations on public-source failure. When the dedicated private model service is configured, saved API model panels run on their existing schedules and the owner can prepare private community drafts. Qualified campaign receipts and weekly readiness reviews have private hosted refresh and historical report access when their migration manifests are configured. The core App Health Operations screen reads scoped production runtime and journey receipts alongside qualified Fleet collector evidence through the private named `FleetProductionRead` binding. The same binding supplies the eight approved Fleet summary metrics; exact configured account-owner and workspace identities fence the read, including active catalog membership. The four existing owner-only read tools use the private named FleetOwnerMcp binding when the SaaS Maker gateway and owner authorization are configured and qualified. The local adapter remains available during migration. The runtime
retains prior qualified evidence while a collector is unavailable. When the migration archive digests are configured, Review & backup also offers authenticated downloads of the historical Site Health evidence and the migrated sitemap inventory snapshot.
