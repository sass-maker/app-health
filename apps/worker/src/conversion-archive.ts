import type { AnalysisQuery } from '@app-health/contracts';
import type { BrowserEnvironment } from './browser-routes.js';
import type { CollectedBrowserBatch } from './browser-analytics.js';
import type { ArchiveScopeCursor, ArchiveScopeWindow } from './browser-archive.js';
import { readBrowserArchiveAuditSegment } from './browser-archive-day-audit.js';

const DAY_MS = 86400000;
// A busy day can have hundreds of tiny, independently flushed browser objects.
// Bound the exact 24h window to 800 GETs + 32 index pages. All shards share
// one deadline, byte/event budgets and evaluation. Product reads stay <=200.
export function conversionObjectLimit(query: AnalysisQuery, from: number, to: number) {
  return query.range === '24h' && to - from === DAY_MS ? 800 : 200;
}
function checkDeadline(deadline: number) {
  if (performance.now() > deadline)
    throw new Error('Conversion scan time limit exceeded; choose a shorter period.');
}
type Reference = { segment_id: string; object_key: string };

async function shardReferences(
  archive: NonNullable<BrowserEnvironment['BROWSER_ARCHIVE']>,
  name: string,
  scope: ArchiveScopeWindow,
  deadline: number,
) {
  const shard = archive.getByName(name);
  if (!shard.archiveSegmentsForScope) throw new Error('Archive scope index unavailable');
  let cursor: ArchiveScopeCursor | null = null;
  const refs: Reference[] = [];
  do {
    checkDeadline(deadline);
    if (refs.length >= 200)
      throw new Error('Conversion scan limit exceeded; choose a shorter period.');
    const page = await shard.archiveSegmentsForScope(scope, cursor, 100);
    refs.push(...page.segments);
    if (page.next_cursor && page.next_cursor.object_key <= (cursor?.object_key ?? ''))
      throw new Error('Archive cursor did not advance');
    cursor = page.next_cursor;
  } while (cursor);
  return refs;
}

async function windowReferences(
  archive: NonNullable<BrowserEnvironment['BROWSER_ARCHIVE']>,
  workspace: string,
  scope: ArchiveScopeWindow,
  deadline: number,
  limit: number,
) {
  const references = new Map<string, Reference>();
  for (let base = 0; base < 16; base += 4) {
    const pages = await Promise.all(
      Array.from({ length: 4 }, (_, offset) =>
        shardReferences(
          archive,
          `${workspace}:browser-archive-v1:${base + offset}`,
          scope,
          deadline,
        ),
      ),
    );
    for (const refs of pages) for (const ref of refs) references.set(ref.object_key, ref);
    if (references.size > limit) throw new Error('Conversion segment limit exceeded.');
  }
  return references;
}

/** Bounded, manifest-verified archive read. It does not establish queue/source completeness. */
export async function readConversionArchive(
  env: BrowserEnvironment,
  workspace: string,
  query: AnalysisQuery,
  from: number,
  to: number,
  budget?: { objects: number; bytes: number },
): Promise<CollectedBrowserBatch[]> {
  const { BROWSER_ARCHIVE: archive, BROWSER_HISTORY: history } = env;
  if (!archive || !history?.get) throw new Error('Conversion archive unavailable');
  if (to <= from || to - from > 30 * DAY_MS) throw new Error('Invalid conversion period');
  const get = history.get.bind(history);
  const deadline = performance.now() + 15000;
  const limit = conversionObjectLimit(query, from, to);
  const references = await windowReferences(
    archive,
    workspace,
    { app_id: query.app_id, environment_id: query.environment_id, from, to },
    deadline,
    limit,
  );
  if (budget) {
    budget.objects += references.size;
    if (budget.objects > limit) throw new Error('Combined conversion segment limit exceeded');
  }
  const batches: CollectedBrowserBatch[] = [];
  const bytes = { compressed: 0, decompressed: 0 };
  let events = 0;
  const refs = [...references.values()];
  // Keep the normal path serial. Dense days use bounded waves so a broken
  // object stops further reads and archive order stays independent of latency.
  const width = refs.length > 200 ? 5 : 1;
  for (let i = 0; i < refs.length; i += width) {
    checkDeadline(deadline);
    const results = await Promise.all(
      refs
        .slice(i, i + width)
        .map((ref) => readBrowserArchiveAuditSegment({ workspace, history: { get } }, ref, bytes)),
    );
    checkDeadline(deadline);
    for (const batch of results.flatMap((result) => result.batches)) {
      if (batch.app_id !== query.app_id || batch.environment_id !== query.environment_id) continue;
      const scoped = batch.events.filter(
        (event) => event.timestamp >= from && event.timestamp < to,
      );
      events += scoped.length;
      if (events > 50000)
        throw new Error('Conversion event limit exceeded; choose a shorter period.');
      if (scoped.length) batches.push({ ...batch, events: scoped });
    }
  }
  if (budget) budget.bytes += bytes.decompressed;
  return batches;
}
