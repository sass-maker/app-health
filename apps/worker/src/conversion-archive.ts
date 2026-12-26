import type { AnalysisQuery } from '@app-health/contracts';
import type { BrowserEnvironment } from './browser-routes.js';
import type { CollectedBrowserBatch } from './browser-analytics.js';
import type { ArchiveScopeCursor, ArchiveScopeWindow } from './browser-archive.js';
import { readBrowserArchiveAuditSegment } from './browser-archive-day-audit.js';

const DAY_MS = 86400000;
// A busy day can have hundreds of tiny, independently flushed browser objects.
// Bound the exact 24h window to 800 GETs + 32 index pages. All shards share
// one deadline, byte/event budgets and evaluation. Product reads stay <=200.
function isFullDay(query: AnalysisQuery, from: number, to: number) {
  return query.range === '24h' && to - from === DAY_MS;
}
export function conversionObjectLimit(query: AnalysisQuery, from: number, to: number) {
  return isFullDay(query, from, to) ? 800 : 200;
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
    checkDeadline(deadline);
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
  const started = performance.now();
  const limit = conversionObjectLimit(query, from, to);
  const references = await windowReferences(
    archive,
    workspace,
    { app_id: query.app_id, environment_id: query.environment_id, from, to },
    started + 15000,
    limit,
  );
  if (budget) {
    budget.objects += references.size;
    if (budget.objects > limit) throw new Error('Combined conversion segment limit exceeded');
  }
  const refs = [...references.values()];
  // Avoid a latency cliff as the rolling day crosses 200 objects. Even 100
  // serial reads at 200ms exceed 15s. Keep index discovery bounded separately.
  const day = isFullDay(query, from, to);
  const deadline = started + (day ? 40000 : 15000);
  const bytes = { compressed: 0, decompressed: 0 };
  const batches: CollectedBrowserBatch[][] = [];
  let events = 0;
  let next = 0;

  // Index reads are complete before starting R2. Each reader holds at most
  // one object and picks up work independently. Keep manifest order for ties.
  async function reader() {
    try {
      while (next < refs.length) {
        checkDeadline(deadline);
        const slot = next++;
        const result = await readBrowserArchiveAuditSegment(
          { workspace, history: { get } },
          refs[slot]!,
          bytes,
        );
        checkDeadline(deadline);
        const scoped: CollectedBrowserBatch[] = [];
        for (const batch of result.batches) {
          if (batch.app_id !== query.app_id || batch.environment_id !== query.environment_id)
            continue;
          const filtered = batch.events.filter(
            (event) => event.timestamp >= from && event.timestamp < to,
          );
          events += filtered.length;
          if (events > 50000)
            throw new Error('Conversion event limit exceeded; choose a shorter period.');
          if (filtered.length) scoped.push({ ...batch, events: filtered });
        }
        batches[slot] = scoped;
      }
    } catch (error) {
      // A failed report must stop scheduling new reads in every lane.
      next = refs.length;
      throw error;
    }
  }

  await Promise.all(Array.from({ length: day ? Math.min(refs.length, 6) : 1 }, reader));
  if (budget) budget.bytes += bytes.decompressed;
  return batches.flat();
}
