import assert from 'node:assert/strict';
import test from 'node:test';
import { adoptionObservations, validAdoption } from '../lib/dashboard-backend/adoption.mjs';
import { qualifyObservation } from '../lib/dashboard-backend/measurement-contract.mjs';

const now = Date.parse('2026-10-30T18:30:00Z');
const projects = ['karte', 'web-playables'].map(id => ({ id, lifecycle: 'active' }));
const other = { actions: 6, accounts: 3, repeat_accounts: 1 };
const sample = { version: 1, ownerRules: 1, end: '2026-10-31',
  records: { karte: { month: { agent: other, owner: other, unknown: other } },
    'open-historia': { month: { other } }, 'war-chest': {} },
  operators: { claims: 1, verified: 0, attributed: 4, channels: { search: 2, unknown: 4 } } };

test('keep claims, owner activity, profiles and embedded account actions distinct', () => {
  const rows = adoptionObservations(projects, sample, now);
  const values = Object.fromEntries(rows.map(r => [r.id, r.value]));
  assert.equal(values['adoption-karte-claims'], 1);
  assert.equal(values['adoption-karte-agent'], 6);
  assert.equal(values['adoption-karte-channel-unknown'], 4);
  assert.equal(values['adoption-karte-accounts'], undefined);
  assert.equal(values['adoption-open-historia-repeat'], 1);
  assert.equal(values['adoption-open-historia-accounts'], 3);
  assert.equal(values['adoption-war-chest-accounts'], undefined);
  assert.equal(rows.at(-1).projectId, 'web-playables');
  for (const row of rows) assert.equal(qualifyObservation(row, new Date(now).toISOString()).qualification, 'proxy');
  assert.deepEqual(adoptionObservations([], sample, now), []);
});

test('fail closed on stale dates, missing exclusions, identifiers, bad counts and attribution', () => {
  assert.equal(validAdoption(sample, now - 1), false);
  assert.equal(validAdoption(sample, now + 86400000), false);
  for (const patch of [{ ownerRules: 0 }, { operatorName: 'private' }, { records: {} },
    { records: { live: { month: { other: { ...other, repeat_accounts: 4 } } } } },
    { operators: { ...sample.operators, channels: { private: 6 } } },
    { operators: { ...sample.operators, channels: { unknown: 5 } } }]) {
    assert.equal(validAdoption({ ...sample, ...patch }, now), false);
  }
});
