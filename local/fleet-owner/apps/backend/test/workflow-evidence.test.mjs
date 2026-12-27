import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importUsageExport, usageObservations, writeUsageEvidence, readUsageEvidence } from '../lib/dashboard-backend/usage-evidence.mjs';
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
  for (const patch of [{tracking:'missing'}, {sampled:true}, {evidence:[]},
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
