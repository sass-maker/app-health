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

test('retain account cohorts separately from observed browser overlap and sign-ins', () => {
  const data = structuredClone(sample);
  const scope = data.records['open-historia'];
  scope.prior = {other};
  scope.week = {other};
  scope.month.other.retained = 1;
  data.sessions = {'saas-maker': {month: {other}}};
  data.portfolio = {karte: {live_connections:0, daily_actions:0,
    browsers:8, repeat_browsers:3, previous_browsers:4, latest_browsers:6, retained_browsers:2,
    mcp_environment:1, mcp_requests:5, mcp_errors:1}};
  data.agentActivity = {profiles:2, views:3, interactions:1, observed:4};
  const all = [...projects, {id:'saas-maker',lifecycle:'active'}];
  const read = () => adoptionObservations(all, data, now);
  const rows = Object.fromEntries(read().map(r => [r.id, r.value]));
  for (const row of read()) {
    const key = row.id.split('-').filter(k => ['retained', 'latest', 'prior'].includes(k))[0];
    if (!key) continue;
    const [start, stop] = row.window.split(' to ').map(Date.parse);
    assert.equal(stop, key === 'prior' ? now - 7 * 86400000 : now);
    assert.equal((stop - start) / 86400000, key === 'retained' ? 14 : 7);
  }
  assert.equal(rows['adoption-karte-receipt'], 0);
  assert.equal(rows['adoption-karte-mcp-requests'], 5);
  assert.equal(rows['adoption-karte-agent-interactions'], 1);
  assert.equal(rows['adoption-karte-retained-browser'], 2);
  assert.equal(rows['adoption-open-historia-retained'], 1);
  assert.equal(rows['adoption-saas-maker-signed-in'], 3);
  assert.equal(rows['adoption-saas-maker-accounts'], undefined);
  for (const patch of [{mcp_errors:6}, {visitor:'private'}, {retained_browsers:1}, {api_requests:2}]) {
    const bad = structuredClone(data);
    Object.assign(bad.portfolio.karte, patch);
    assert.deepEqual(adoptionObservations(all, bad, now), []);
  }
  scope.month.other.retained = 2;
  assert.deepEqual(read(), []);
});

test('report preserves unknowns, distinguishes sign-ins and does not total accounts', async () => {
  const { portfolioText } = await import('../lib/dashboard-backend/adoption-signals.mjs');
  const text = portfolioText({ ...sample, portfolio: { 'saas-maker': {live_connections:0, daily_actions:0} },
    sessions: { 'saas-maker': {month:{other}} } });
  assert.ok(text.includes('| saas-maker | — | — | — | — | 3 | — | — | — | 0 |'));
  assert.ok(text.includes('Karte agent profiles · 6'));
  assert.throws(() => portfolioText(sample));
});

test('catalog validation rejects private or unknown scopes and impossible agent activity', () => {
  const unknown = { ...sample, portfolio: { 'unregistered-test-scope': {live_connections:0} } };
  assert.equal(validAdoption(unknown, now), false);
  assert.equal(validAdoption(unknown, now, ['unregistered-test-scope']), true);
  for (const patch of [{views:4}, {interactions:3}, {profiles:5}, {observed:-1}, {visitor:'private'}]) {
    assert.equal(validAdoption({...sample, agentActivity:{profiles:1,observed:3,views:2,interactions:1,...patch}}, now), false);
  }
});
