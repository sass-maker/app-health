import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeUsageSnapshots, importUsageExport, usageObservations, writeUsageEvidence, readUsageEvidence } from '../lib/dashboard-backend/usage-evidence.mjs';
import { qualifyObservation } from '../lib/dashboard-backend/measurement-contract.mjs';

const projects = [{ id: 'one', lifecycle: 'active' }, { id: 'old', lifecycle: 'past' }];
const end = '2026-10-31T00:00:00.000Z';
const row = {
  windowStart: '2026-10-01T00:00:00.000Z', windowEnd: end, checkedAt: end,
  proxy: { unit: 'sessions', count: 5 }, tracking: 'partial',
  evidence: [{ source: 'app-health.browser-report' }], events: [{ count: 11 }],
  core: { count: 2, definition: 'Completed checks', qualified: false, precision: 'lower_bound',
    coverage: 'partial', lastUsedAt: '2026-10-25T00:00:00.000Z' },
};
function imported(record) {
  return importUsageExport({ kind: 'portfolio-usage', schemaVersion: 1,
    usage: { updatedAt: record.checkedAt, records: { one: record, old: row, foreign: row } } }, projects);
}

test('workflow receipts remain unqualified and independent of audience and total events', () => {
  const snapshot = imported(row);
  assert.deepEqual(Object.keys(snapshot.workflows), ['one']);
  const readings = usageObservations(projects, snapshot);
  assert.deepEqual(readings.map(x => x.value), [5, 11, 2]);
  const workflow = readings.at(-1);
  assert.equal(workflow.id, 'monthly-workflow-receipts');
  assert.equal(qualifyObservation(workflow, end).qualification, 'proxy');
  assert.equal(qualifyObservation(workflow, '2026-11-01T00:00:01Z').measurement.state, 'stale');
});

test('reject incomplete, invalid, unsupported and sampled receipt evidence', () => {
  for (const patch of [{tracking:'missing'}, {sampled:true}, {sampled:'true'}, {sampled:1},
    {events:[{count:2,precision:'estimate'}]}, {evidence:[]},
    {windowEnd:'2026-10-30T00:00:00Z'}, {checkedAt:'2026-10-30T23:00:00Z'},
    {windowStart:'invalid'}, {checkedAt:'2100-01-01T00:00:00Z'}]) {
    assert.deepEqual(imported({...row,...patch}).workflows, {});
  }
  for (const patch of [{count:0},{count:-1},{count:1.5},{count:Number.MAX_SAFE_INTEGER+1},
    {qualified:true},{precision:'estimate'},{lastUsedAt:end},{definition:' '}]) {
    assert.deepEqual(imported({...row,core:{...row.core,...patch}}).workflows, {});
  }
});

test('workflow-only import, browser refresh and replay preserve independent timestamps and counts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-evidence-'));
  const path = join(dir, 'usage.json');
  t.after(() => {
    for (const date of ['2026-10-30','2026-10-31']) unlinkSync(join(dir, 'usage-history', date + '.json'));
    unlinkSync(path);
    rmdirSync(join(dir, 'usage-history'));
    rmdirSync(dir);
  });
  const browser = imported({...row,core:null});
  writeUsageEvidence(browser, path);
  const local = imported({...row,proxy:{count:1,unit:'users'},events:[],evidence:[{source:'Local receipts'}]});
  assert.deepEqual(local.records, {});
  writeUsageEvidence(local, path);
  writeUsageEvidence(browser, path);
  writeUsageEvidence(imported({...row,windowStart:'2026-09-30T00:00:00Z',windowEnd:'2026-10-30T00:00:00Z',
    checkedAt:'2026-10-30T00:00:00Z',evidence:[{source:'Local receipts'}],core:{...row.core,count:20}}), path);
  const saved = readUsageEvidence(path);
  assert.equal(saved.workflows.one.end, end);
  assert.equal(saved.workflows.one.source, 'Local receipts');
  assert.deepEqual(usageObservations(projects, saved).map(x => x.value), [5,11,2]);
});

test('missing or rejected workflow counts cannot replace audience evidence', () => {
  for (const core of [null, { ...row.core, count: 0 }, { ...row.core, qualified: true }]) {
    const snapshot = imported({ ...row, core, evidence: [{ source: 'Local receipts' }] });
    assert.deepEqual(snapshot.records, {});
    assert.deepEqual(snapshot.workflows, {});
    assert.equal(imported({ ...row, core }).records.one.count, 5);
  }
});

test('legacy audience records without provenance retain browser units only', () => {
  for (const evidence of [[], undefined]) {
    for (const unit of ['sessions','browsers']) {
      const snapshot = imported({...row, evidence, core:null, proxy:{count:5,unit}});
      assert.equal(snapshot.records.one.count, 5);
      assert.deepEqual(snapshot.workflows, {});
    }
    for (const unit of ['devices','users']) {
      assert.deepEqual(imported({checkedAt:end, evidence, proxy:{count:1,unit}}).records, {});
    }
  }
});

test('an event-filtered audience cannot shrink the full production report', () => {
  for (const [count,actionEvents,sampled] of [[382,5,false],[1120,1,true]]) {
    const audience = imported({...row, core:null, sampled, proxy:{unit:'browsers',count}, events:[{count:actionEvents}]});
    const event = imported({...row, core:{...row.core,count:1}, proxy:{unit:'browsers',count:1},
      events:[{count:1}], evidence:[{source:'App Health events'}]});
    const merged = mergeUsageSnapshots(event, audience);
    assert.deepEqual(merged.records.one, audience.records.one);
    assert.deepEqual(usageObservations(projects, merged).map(x => x.value), [count,actionEvents,1]);
  }
});

test('malformed internal evidence cannot interrupt other products', () => {
  for (const evidence of [{},[null]]) {
    const snapshot = importUsageExport({ kind:'portfolio-usage', schemaVersion:1,
      usage:{ updatedAt:end, records:{one:row,'domain-inbox':{...row,evidence,proxy:{unit:'users',count:1}}} }
    }, [...projects, {id:'domain-inbox',lifecycle:'active'}]);
    assert.deepEqual(Object.keys(snapshot.workflows), ['one']);
    assert.deepEqual(Object.keys(snapshot.records), ['one']);
  }
});

test('reuse the production report once and accept only a scoped completion inside its window', async () => {
  const { collectUsageEvidence } = await import('../lib/dashboard-backend/usage-evidence.mjs');
  const product = { id: 'looptv', name: 'LoopTV', lifecycle: 'active', status: 'active' };
  const to = Date.parse(end);
  const event = { name: 'looptv.playback.sustained_30s', count: 3, last_seen: to - 1 };
  for (const [patch, expected] of [[{}, 3], [{ sampled: true }], [{ source: 'local' }],
    [{ events: [event, event] }], [{ events: [{ ...event, last_seen: to }] }],
    [{ events: [{ ...event, name: 'looptv.cta.play' }] }], [{ events: [] }]]) {
    let calls = 0;
    const snapshot = await collectUsageEvidence({ projects: [product], credential: 'fixture', now: () => end,
      fetcher: async url => {
        calls++;
        return { ok: true, json: async () => url.endsWith('/v1/apps')
          ? { apps: [{ app: { id: 'app', name: 'LoopTV' }, environments: [{ name: 'production', id: 'prod' }] }] }
          : { from: to - 30 * 86400000, to, sessions: 7, sampled: false, source: 'analytics-engine', events: [event], ...patch } };
      } });
    assert.equal(calls, 2);
    assert.equal(snapshot.records.looptv.count, 7);
    assert.equal(snapshot.workflows?.looptv?.count, expected);
  }
});

test('dated gaps are never counts and are restricted to current projects and known fields', async () => {
  const { mergeTargets, targetObservations } = await import('../lib/dashboard-backend/workflow-evidence.mjs');
  const gap = { definition: 'Save completed', checked: end, scope: 'Local device only' };
  const targets = mergeTargets({ one: gap }, { old: gap, one: { ...gap, checked: row.windowStart, extra: 1 }, bad: {} });
  assert.deepEqual(targets.one, gap);
  assert.equal(targets.bad, undefined);
  const results = targetObservations(projects, targets);
  assert.equal(results.length, 1);
  assert.equal(qualifyObservation(results[0], end).measurement.state, 'missing');
  assert.equal(results[0].value, null);
});

test('historical counts do not hide a dated measurement gap', () => {
  const snapshot = imported(row);
  snapshot.targets = { one: { definition: 'Current target', checked: end, scope: 'Device only' } };
  const historical = { ...snapshot.workflows.one, start: '2020-01-01T00:00:00.000Z',
    end: '2020-01-31T00:00:00.000Z', checked: '2020-01-31T00:00:00.000Z' };
  snapshot.workflows.one = historical;
  assert.deepEqual(usageObservations(projects, snapshot).slice(-2).map(x => x.value), [2, null]);
});

test('Paths accepts research notes opened from Explore only', async () => {
  const { primaryReceipt } = await import('../lib/dashboard-backend/primary-actions.mjs');
  const to = Date.parse(end);
  const report = { source: 'analytics-engine', sampled: false, from: to - 30 * 86400000, to };
  const read = (name) => primaryReceipt('what-it-takes-to-win', { ...report, events: [{ name, count: 3, last_seen: to - 1 }] }, end);
  assert.equal(read('archive_research_opened').definition, 'Research notes opened from Explore');
  assert.equal(read('archive_research_opened').count, 3);
  assert.equal(read('archive_opened'), null);
  assert.equal(read('evidence_room_opened'), null);
});
