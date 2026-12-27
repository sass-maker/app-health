import { qualifyObservation } from './measurement-contract.mjs';
import { primaryReceipt } from './primary-actions.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { activityObservations, mergeEntryTraffic } from './activity-proxy.mjs';
import { workflowEvidence, mergeWorkflows, workflowObservations, mergeTargets, targetObservations } from './workflow-evidence.mjs';
import { collectUsageEvidence as collectReports, importUsageExport as importAggregates, usageObservations as aggregateObservations, mergeUsageSnapshots, usageTimestamp as iso } from './usage-evidence-core.mjs';
export * from './usage-evidence-core.mjs';
export function collectUsageEvidence(options) {
  return collectReports({ ...options, extractReceipt: primaryReceipt });
}

const execFileAsync = promisify(execFile);

export const defaultUsageEvidencePath = () => join(process.env.HOME, 'Library/Application Support/Fleet Ops/founder-control/app-health-usage.json');

export function importUsageExport(bundle, projects) {
  const snapshot = importAggregates(bundle, projects);
  const workflows = {};
  for (const id of Object.keys(snapshot.records)) {
    const row = bundle.usage.records[id];
    const outcome = workflowEvidence(row);
    if (outcome) workflows[id] = outcome;
    // A workflow-only import must not replace the product's separate audience
    // report with a null browser count or an unrelated local-account count.
    const source = row.evidence?.[0]?.source;
    // An event-filtered report measures only browsers with that action.
    const browser = !['devices', 'users'].includes(row.proxy?.unit)
      && (source == null || source === 'app-health.browser-report' || source === 'App Health');
    if (snapshot.records[id].source === 'app-health.browser-report' && !browser) {
      delete snapshot.records[id];
    }
  }
  return { ...snapshot, workflows };
}

export function usageObservations(projects, snapshot) {
  const receipts = workflowObservations(projects, snapshot?.workflows);
  const measured = new Set(receipts.filter(row => qualifyObservation(row).measurement.state === 'current').map(row => row.projectId));
  const gaps = targetObservations(projects, snapshot?.targets).filter(row => !measured.has(row.projectId));
  return [...aggregateObservations(projects, snapshot), ...receipts, ...activityObservations(projects, snapshot), ...gaps];
}

export function readUsageEvidence(path = defaultUsageEvidencePath()) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

// Persist aggregates only. No provider response, token, actor ID or URL query
// is written to disk. Daily history makes comparisons reproducible.
export function writeUsageEvidence(snapshot, path = defaultUsageEvidencePath()) {
  const previous = readUsageEvidence(path);
  snapshot = mergeUsageSnapshots(snapshot, previous);
  const entryTraffic = mergeEntryTraffic(previous?.entryTraffic, snapshot.entryTraffic);
  if (Object.keys(entryTraffic).length) snapshot.entryTraffic = entryTraffic;
  else delete snapshot.entryTraffic;
  const targets = mergeTargets(previous?.targets, snapshot.targets);
  if (Object.keys(targets).length) snapshot.targets = targets;
  else delete snapshot.targets;
  const workflows = mergeWorkflows(previous?.workflows, snapshot.workflows);
  if (Object.keys(workflows).length) snapshot.workflows = workflows;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const data = `${JSON.stringify(snapshot, null, 2)}\n`;
  writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, path);
  const day = iso(snapshot.observedAt)?.slice(0, 10);
  if (day) {
    const history = join(dirname(path), 'usage-history');
    mkdirSync(history, { recursive: true, mode: 0o700 });
    const historic = join(history, `${day}.json`);
    const tempHistory = `${historic}.${randomUUID()}.tmp`;
    writeFileSync(tempHistory, data, { mode: 0o600, flag: 'wx' });
    renameSync(tempHistory, historic);
  }
}

export async function appHealthCredential({ env = process.env, readSecret = execFileAsync } = {}) {
  if (env.APP_HEALTH_READ_TOKEN) return env.APP_HEALTH_READ_TOKEN;
  try {
    const result = await readSecret('/usr/bin/security', ['find-generic-password', '-s', 'com.sassmaker.site-health.app-health-read', '-a', 'owner', '-w'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000,
    });
    const token = String(result.stdout ?? '').trim();
    if (token) return token;
  } catch { /* The scoped connection is optional; unavailable stays unknown. */ }
  return null;
}
