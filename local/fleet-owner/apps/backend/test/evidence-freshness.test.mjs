import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  AI_COLLECTION_UNAVAILABLE,
  buildEvidenceEnvelope,
  readRefreshReceipt,
  recordRefreshReceipt,
  reconcileAbandonedRefreshReceipts,
  isRefreshReceiptWithinInterval,
  refreshReceiptSchedule,
  withRefreshReceipt,
} from '../lib/dashboard-backend/evidence-freshness.mjs';
import { DashboardStore } from '../lib/dashboard-backend/store.mjs';

test('legacy AI approval receipts report the missing connection without rewriting history or freshness', () => {
  const store = new DashboardStore({ databasePath: join(mkdtempSync(join(tmpdir(), 'ai-receipt-')), 'dashboard.sqlite') });
  try {
    recordRefreshReceipt(store, { family: 'ai', runId: 'old-blocker', state: 'unavailable',
      startedAt: '2026-10-27T00:00:00.000Z', finishedAt: '2026-10-27T00:00:00.000Z',
      code: 'AI_RECURRING_APPROVAL_REQUIRED', summary: 'Recurring paid AI collection requires approval.' });
    const receipt = readRefreshReceipt(store, 'ai');
    assert.deepEqual(receipt.failure, AI_COLLECTION_UNAVAILABLE);
    assert.equal(receipt.lastAttemptAt, '2026-10-27T00:00:00.000Z');
    assert.equal(store.getMetadata('evidence-refresh:ai:portfolio').value.failure.code, 'AI_RECURRING_APPROVAL_REQUIRED');
    const envelope = buildEvidenceEnvelope({ family: 'ai', receipt,
      rows: [{ observedAt: '2026-09-05T12:00:00.000Z' }], now: '2026-11-08T00:00:00.000Z' });
    assert.equal(envelope.state, 'unavailable');
    assert.equal(envelope.lastSuccessAt, '2026-09-05T12:00:00.000Z');
    assert.equal(envelope.observedAt, '2026-09-05T12:00:00.000Z');
    assert.deepEqual(envelope.failure, AI_COLLECTION_UNAVAILABLE);
  } finally { store.close(); }
});

test('failed refresh never advances successful evidence freshness', () => {
  const store = new DashboardStore({
    databasePath: join(mkdtempSync(join(tmpdir(), 'evidence-freshness-')), 'dashboard.sqlite'),
  });
  try {
    recordRefreshReceipt(store, {
      runId: 'metric_one', family: 'drank', scope: 'portfolio', state: 'succeeded',
      startedAt: '2026-08-17T00:00:00.000Z', finishedAt: '2026-08-17T00:01:00.000Z',
      label: 'Portfolio D-Rank', summary: 'completed',
    });
    recordRefreshReceipt(store, {
      runId: 'metric_two', family: 'drank', scope: 'portfolio', state: 'failed',
      startedAt: '2026-08-21T00:00:00.000Z', finishedAt: '2026-08-21T00:01:00.000Z',
      label: 'Portfolio D-Rank', summary: '/Users/private/provider failed',
    });
    const receipt = readRefreshReceipt(store, 'drank');
    assert.equal(receipt.lastSuccessAt, '2026-08-17T00:01:00.000Z');
    assert.equal(receipt.failure.message.includes('/Users/'), false);
    const envelope = buildEvidenceEnvelope({
      family: 'drank',
      rows: [{ status: 'stale', observedAt: '2026-08-17T00:00:00.000Z', signal: { value: 42, observedAt: '2026-08-17T00:00:00.000Z' } }],
      receipt,
      now: '2026-08-21T12:00:00.000Z',
    });
    assert.equal(envelope.state, 'failed');
    assert.equal(envelope.observedAt, '2026-08-17T00:00:00.000Z');
    assert.equal(envelope.lastSuccessAt, '2026-08-17T00:01:00.000Z');
  } finally {
    store.close();
  }
});

test('persisted usage receipts schedule from completion, recover abandoned runs, and bound clock skew', () => {
  const store = new DashboardStore({
    databasePath: join(mkdtempSync(join(tmpdir(), 'evidence-schedule-')), 'dashboard.sqlite'),
  });
  const intervalMs = 24 * 60 * 60_000;
  try {
    assert.equal(refreshReceiptSchedule(readRefreshReceipt(store, 'usage'), intervalMs, Date.parse('2026-11-24T00:00:00Z')), null);
    recordRefreshReceipt(store, {
      runId: 'usage_one', family: 'usage', scope: 'portfolio', state: 'failed',
      startedAt: '2026-11-23T00:00:00.000Z', finishedAt: '2026-11-23T01:00:00.000Z',
      summary: 'partial fixture',
    });
    const receipt = readRefreshReceipt(store, 'usage');
    const schedule = refreshReceiptSchedule(receipt, intervalMs, Date.parse('2026-11-24T00:00:00Z'));
    assert.equal(schedule.at, Date.parse('2026-11-24T01:00:00.000Z'));
    assert.equal(refreshReceiptSchedule(receipt, intervalMs, schedule.at - 1).at, schedule.at);
    assert.equal(refreshReceiptSchedule(receipt, intervalMs, schedule.at).at, schedule.at);

    recordRefreshReceipt(store, {
      runId: 'usage_two', family: 'usage', scope: 'portfolio', state: 'unavailable',
      startedAt: '2026-11-25T00:00:00.000Z', finishedAt: '2026-11-25T00:05:00.000Z',
      summary: 'future clock fixture',
    });
    const futureReceipt = readRefreshReceipt(store, 'usage');
    const now = Date.parse('2026-11-24T00:00:00Z');
    assert.equal(refreshReceiptSchedule(futureReceipt, intervalMs, now).at, now);
    assert.equal(isRefreshReceiptWithinInterval(futureReceipt, intervalMs, now), false,
      'future-dated success receipts cannot suppress a due collection');

    recordRefreshReceipt(store, {
      runId: 'usage_abandoned', family: 'usage', scope: 'portfolio', state: 'failed',
      startedAt: '2026-11-22T00:00:00.000Z', finishedAt: '2026-11-24T00:00:00.000Z',
      code: 'REFRESH_ABANDONED', summary: 'abandoned fixture',
    });
    const abandoned = readRefreshReceipt(store, 'usage');
    assert.equal(refreshReceiptSchedule(abandoned, intervalMs, Date.parse('2026-11-24T12:00:00Z')).at,
      Date.parse('2026-11-23T00:00:00Z'));
    assert.equal(refreshReceiptSchedule(abandoned, intervalMs, Date.parse('2026-11-24T12:00:00Z'), { startup: true }).at,
      Date.parse('2026-11-24T12:00:00Z'));

    const running = { ...abandoned, state: 'running', failure: null, finishedAt: null };
    assert.equal(refreshReceiptSchedule(running, intervalMs, now, { startup: true }).at, now);
    assert.equal(refreshReceiptSchedule(running, intervalMs, now, { startup: false }).at,
      Date.parse('2026-11-23T00:00:00Z'));
    assert.equal(isRefreshReceiptWithinInterval({ state: 'succeeded', lastAttemptAt: '2026-11-23T23:00:00Z' }, intervalMs, now), true);
  } finally {
    store.close();
  }
});

test('a current observation is fresh without requiring a refresh receipt', () => {
  const envelope = buildEvidenceEnvelope({
    family: 'search',
    rows: [{ observedAt: '2026-08-21T08:00:00.000Z' }],
    now: '2026-08-21T12:00:00.000Z',
  });
  assert.equal(envelope.state, 'fresh');
  assert.equal(envelope.lastSuccessAt, '2026-08-21T08:00:00.000Z');
});

test('successful refresh cannot make stale or missing Drank measurements fresh', () => {
  const receipt = {
    state: 'succeeded',
    lastAttemptAt: '2026-09-11T01:18:00.000Z',
    lastSuccessAt: '2026-09-11T01:19:00.000Z',
  };
  for (const rows of [[], [{ status: 'stale', observedAt: '2026-08-17T04:52:48.950Z', signal: { value: 42, observedAt: '2026-08-17T04:52:48.950Z' } }]]) {
    const envelope = buildEvidenceEnvelope({
      family: 'drank', rows, receipt, now: '2026-09-11T02:00:00.000Z',
    });
    assert.equal(envelope.state, 'stale');
    assert.equal(envelope.lastSuccessAt, receipt.lastSuccessAt);
    assert.equal(envelope.observedAt, rows[0]?.observedAt ?? null);
    assert.equal(envelope.freshUntil, rows.length ? '2026-08-24T04:52:48.950Z' : null);
  }
  const measured = buildEvidenceEnvelope({
    family: 'drank',
    rows: [{ status: 'fresh', observedAt: '2026-09-11T01:18:30.000Z', signal: { value: 42, observedAt: '2026-09-11T01:18:30.000Z' } }],
    receipt,
    now: '2026-09-11T02:00:00.000Z',
  });
  assert.equal(measured.state, 'fresh');
  assert.equal(measured.freshUntil, '2026-09-18T01:18:30.000Z');
});

const runningReceipt = Object.freeze({
  schemaVersion: 'site-health.refresh-receipt.v1',
  source: 'search',
  scope: 'portfolio',
  projectId: null,
  runId: 'metric_stuck',
  label: 'Portfolio Search Console evidence',
  state: 'running',
  lastAttemptAt: '2026-09-05T07:38:47.096Z',
  lastSuccessAt: '2026-08-22T07:43:48.850Z',
  finishedAt: null,
  resultCount: null,
  failure: null,
});

test('a refresh still running past the abandonment bound reports failed, not refreshing', () => {
  const inFlight = buildEvidenceEnvelope({
    family: 'search',
    receipt: runningReceipt,
    now: '2026-09-05T09:38:47.096Z', // two hours in
  });
  assert.equal(inFlight.state, 'refreshing');

  const abandoned = buildEvidenceEnvelope({
    family: 'search',
    receipt: runningReceipt,
    now: '2026-09-05T15:38:47.096Z', // eight hours in
  });
  assert.equal(abandoned.state, 'failed');
  assert.equal(abandoned.failure.code, 'REFRESH_ABANDONED');
  // The stale success it was hiding is still reported honestly.
  assert.equal(abandoned.lastSuccessAt, '2026-08-22T07:43:48.850Z');
});

test('abandoned receipts are retired in the store without losing the last success', () => {
  const store = new DashboardStore({
    databasePath: join(mkdtempSync(join(tmpdir(), 'evidence-abandoned-')), 'dashboard.sqlite'),
  });
  try {
    store.setMetadata('evidence-refresh:search:portfolio', runningReceipt);
    store.setMetadata('evidence-refresh:psi:portfolio', {
      ...runningReceipt,
      source: 'psi',
      runId: 'metric_live',
      lastAttemptAt: '2026-09-05T15:00:00.000Z',
    });

    const reconciled = reconcileAbandonedRefreshReceipts(store, { now: '2026-09-05T15:38:47.096Z' });
    assert.deepEqual(reconciled.map((item) => item.key), ['evidence-refresh:search:portfolio']);

    const retired = readRefreshReceipt(store, 'search');
    assert.equal(retired.state, 'failed');
    assert.equal(retired.finishedAt, '2026-09-05T15:38:47.096Z');
    assert.equal(retired.failure.code, 'REFRESH_ABANDONED');
    assert.equal(retired.lastSuccessAt, '2026-08-22T07:43:48.850Z');
    // A run that started 38 minutes ago is still in flight and is left alone.
    assert.equal(readRefreshReceipt(store, 'psi').state, 'running');
  } finally {
    store.close();
  }
});

test('a collector that throws records a terminal failed receipt', async () => {
  const store = new DashboardStore({
    databasePath: join(mkdtempSync(join(tmpdir(), 'evidence-receipt-')), 'dashboard.sqlite'),
  });
  try {
    const run = {
      family: 'search',
      scope: 'portfolio',
      runId: 'search_one',
      label: 'Portfolio Search Console evidence',
      startedAt: '2026-09-05T08:00:00.000Z',
    };
    await assert.rejects(
      withRefreshReceipt(
        store,
        run,
        () => {
          assert.equal(readRefreshReceipt(store, 'search').state, 'running');
          throw Object.assign(new Error('Google Application Default Credentials are unavailable'), {
            code: 'SEARCH_CONSOLE_CREDENTIALS_UNAVAILABLE',
          });
        },
        { now: () => '2026-09-05T08:00:30.000Z', signals: [] },
      ),
      /Application Default Credentials/,
    );
    const receipt = readRefreshReceipt(store, 'search');
    assert.equal(receipt.state, 'failed');
    assert.equal(receipt.finishedAt, '2026-09-05T08:00:30.000Z');
    assert.equal(receipt.failure.code, 'SEARCH_CONSOLE_CREDENTIALS_UNAVAILABLE');
  } finally {
    store.close();
  }
});

test('a collector stopped by a signal records failed rather than staying running', async () => {
  const store = new DashboardStore({
    databasePath: join(mkdtempSync(join(tmpdir(), 'evidence-signal-')), 'dashboard.sqlite'),
  });
  const interrupts = [];
  try {
    await withRefreshReceipt(
      store,
      { family: 'psi', scope: 'portfolio', runId: 'psi_one', label: 'Portfolio PSI' },
      async () => {
        process.emit('SIGTERM');
        return 'the work never got this far in a real stop';
      },
      {
        now: () => '2026-09-05T08:10:00.000Z',
        signals: ['SIGTERM'],
        onInterrupt: (signal) => interrupts.push(signal),
      },
    );
    assert.deepEqual(interrupts, ['SIGTERM']);
    const receipt = readRefreshReceipt(store, 'psi');
    assert.equal(receipt.state, 'failed');
    assert.equal(receipt.failure.code, 'REFRESH_INTERRUPTED');
    assert.equal(receipt.finishedAt, '2026-09-05T08:10:00.000Z');
  } finally {
    store.close();
  }
});

test('a succeeded receipt records how many surfaces the run actually covered', async () => {
  const store = new DashboardStore({
    databasePath: join(mkdtempSync(join(tmpdir(), 'evidence-coverage-')), 'dashboard.sqlite'),
  });
  try {
    await withRefreshReceipt(
      store,
      { family: 'psi', scope: 'portfolio', runId: 'psi_partial', label: 'Portfolio PSI' },
      async () => ({ completed: 6, failed: [] }),
      {
        now: () => '2026-09-05T08:20:00.000Z',
        signals: [],
        summarize: (result) => ({ resultCount: result.completed }),
      },
    );
    // Six of the 36 public targets: the receipt succeeded, but it must not read
    // like the full sweep the backend launches.
    assert.equal(readRefreshReceipt(store, 'psi').resultCount, 6);
  } finally {
    store.close();
  }
});
