import { buildWeeklyReview } from './weekly-review-core.mjs';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildReadinessProjection } from './readiness.mjs';

export function createWeeklyReview({ store, observations = [], now = new Date().toISOString(), path = join(process.env.HOME, 'Library/Application Support/Fleet Ops/founder-control/weekly-review.json') }) {
  let previous = null;
  try { previous = JSON.parse(readFileSync(path, 'utf8')); } catch { /* First baseline. */ }
  const projection = buildReadinessProjection({ ...store.rebuildProjections(), observations, generatedAt: now });
  const report = buildWeeklyReview({projection, previous, now});
  const {week} = report;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, path);
  const history = join(dirname(path), 'weekly-reviews');
  mkdirSync(history, { recursive: true, mode: 0o700 });
  const historic = join(history, `${week}.json`);
  const historyTemporary = `${historic}.${randomUUID()}.tmp`;
  writeFileSync(historyTemporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(historyTemporary, historic);
  return report;
}
