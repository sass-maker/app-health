# Verified endpoint history compaction

Tracking and production approval: [#130](https://github.com/sass-maker/app-health/issues/130).

## Source behavior

Recent reads stay on indexed D1. With grouped compaction, minute aggregates
remain hot for at least seven days, hourly aggregates for at least 400 days, and daily aggregates remain
in D1. The existing scheduled compactor keeps its 35-day minute window
until `ENDPOINT_GROUPED_MINUTES_ENABLED=enabled` explicitly selects grouped
retirement. Compaction preserves the complete higher-resolution aggregate history
in immutable, checksummed gzip objects. It never stores raw requests.

Version 3 packs the minute rows of one application environment and UTC hour
together, with each series' dimensions written once. Versions 2 and 3 preserve
the exact 1,000 ms measurements from migration 0045. Version 1 objects remain
readable with their original measurement coverage.

Minute compaction verifies each included series against its hourly rollup.
Hourly compaction still handles one complete series per UTC day and verifies
it against the daily rollup. A scheduled invocation processes at most 32
partitions within a shared 10-second budget. It checks counters, histograms,
bytes, sampling and last-seen values, writes and reads back the archive, and records a shadow
manifest. Only a transaction that still matches every source field and the
complete partition size can mark the manifest retired and remove its rows.
Concurrent attempts, a changed snapshot and failed verification preserve hot
data. Readers select hot data and retired manifests in the same D1 transaction
before loading immutable objects, so retirement cannot double counts.

Limits per partition are 2,000 minute rows for an environment hour and 1,440
rows for a single series, with 8 MiB uncompressed, 4 MiB gzip, and a 1.9 MB
retirement SQL payload. A dense minute hour falls back to one complete series
for that hour until the remaining group fits. A late upload completion can
record a verified shadow, but cannot start retirement after the time budget.
An already issued D1 transaction may complete after the caller times out;
retry uses the durable manifest and source rows to determine progress.

Historical reads are bounded to 128 objects, 20,000 selected rows, 16 MiB
total uncompressed bytes, four concurrent object reads, and a 10-second cold
read budget. Missing/corrupt objects and exceeded limits return unavailable,
never zero. Large historical fleet-wide reports can exceed these bounds; this
is an explicit coverage limit, not a claim of unlimited archive querying.

## Evidence collected September 30, 2026

A read-only production query found 20,882 minute, 4,002 hourly and 1,174 daily
rollup rows. At the time, none were older than the original 35-day policy.
The database size reported by D1
was 99,819,520 bytes; this includes other tables and is not endpoint-only size.

A synthetic 1,440-row minute partition used 797,761 bytes of row JSON and
797,974 bytes in the canonical archive envelope; gzip used 16,820 bytes.
This fixture establishes compression behavior, not production storage savings.
SQLite failure/retry/race tests and real workerd D1/R2 tests verify historical
India-day edge reads before and after minute and hourly retirement.

## Production release gate

The implementation is inactive by default. These steps require the separately
reviewed production setup; source approval alone does not activate retirement.

1. Qualify the exact merged source and CI, and take a private D1 recovery backup.
2. Review additive migration `0027_endpoint_cold_archives.sql` and apply it
   with the repository's production migration script.
3. Provision a dedicated App Health R2 bucket (proposed name
   `app-health-endpoint-history`) with no expiration lifecycle, and attribute it
   to canonical project `app-health` in the Fleet catalog. Regenerate consumers.
   The existing browser-history bucket expires after 30 days and is unsuitable.
4. Bind it as `ENDPOINT_HISTORY`, keeping `ENDPOINT_COMPACTION_ENABLED` absent.
   Release the reader first; qualify a synthetic isolated archive and recovery
   drill without changing real report counts.
5. Verify object recovery, retention policy, deployed source, current read parity
   and historical report bounds. Activate scheduled retirement only after this
   evidence and explicit activation approval.

When upgrading an existing endpoint archive, apply migration
`0046_endpoint_archive_formats.sql` before releasing the grouped reader and
writer. Keep the existing archive binding. Leave
`ENDPOINT_GROUPED_MINUTES_ENABLED` unset while validating the reader, ordinary
scheduled retirement and an isolated grouped canary. Enable this switch after
the grouped readback and recovery checks succeed. Removing the switch restores
the 35-day eligibility window for any future minute retirements. Keep a reader
that supports every archive format already written.

## Operational recovery

The durable checkpoint is `endpoint_cold_archives.source_removed_at`: NULL
means the original rows remain authoritative; non-NULL means the verified
object supplies that resolution. Scheduled completion logs report state and
row count; failures emit `endpoint_compaction_failed` without route data.
Inspect aggregate shadow/retired manifest counts to distinguish incomplete
work from successful retirement.

To stop new work, remove the activation flag while retaining the reader and
the history binding. After grouped retirement, the reader must support
all archive versions present in the manifests. Preserve the bucket, manifests
and daily aggregates.
If an object is unavailable, restore the exact checksummed object from recovery
storage and verify it before retrying the read. Never substitute an empty
object or delete a manifest to make a report appear healthy.

### Private seven-day maintenance

Run `node apps/worker/scripts/endpoint-minute-retention.mjs --config <remote-binding-config> --directory <private-recovery-directory> --day YYYY-MM-DD` to archive one completed UTC day. The Wrangler configuration must bind the App Health database as `DB` and its private history bucket as `HISTORY`. Store the independent recovery copy outside shared folders.

The default mode creates verified backups. `--mode apply` also retires matching rows after checking all hourly metrics. It leaves the 18:00 UTC hour in D1 for exact India-calendar report boundaries and rollback. `--mode restore` rehydrates archived minutes without overwriting existing data. An active day lease prevents concurrent restoration and retirement. Each invocation covers a single date and rejects days still in the recent seven-day window or already subject to legacy retirement. Archive and apply do no data writes on an empty day.
