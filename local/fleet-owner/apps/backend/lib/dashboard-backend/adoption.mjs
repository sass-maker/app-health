import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isCurrentPortfolioProject } from './domain-scope.mjs';
import { observationWindow, sessionScopes, signalObservations, validSignals } from './adoption-signals.mjs';

function catalogIds() {
  const path = new URL('../../../../catalog/projects.json', import.meta.url);
  try {
    return JSON.parse(readFileSync(path, 'utf8')).projects
      .filter(p => p.lifecycle.portfolioStatus === 'active').map(p => p.id);
  } catch { return []; }
}

const directory = join(homedir(), '.fleet', 'usage');
const provider = join(directory, 'adoption.py');
const cache = join(directory, 'adoption.json');
const games = ['open-historia', 'idle-startup', 'ember-road', 'war-chest'];
const products = ['karte', 'live', 'rolepatch', 'anime-list', 'swe-interview-prep', 'starboard', ...games];
const channels = ['search', 'assistant', 'github', 'directory', 'recommendation', 'social', 'other', 'unknown'];
const count = n => Number.isSafeInteger(n) && n >= 0;
const fields = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(key => keys.includes(key));
const day = 86400000;
const today = now => new Date(now + 330 * 60000).toISOString().slice(0, 10);

function validPeriod(period) {
  return fields(period, ['other', 'agent', 'unknown', 'fixture', 'owner'])
    && Object.values(period).every(row => fields(row, ['actions', 'accounts', 'repeat_accounts', 'retained'])
      && [row.actions, row.accounts, row.repeat_accounts].every(count)
      && (!Object.hasOwn(row, 'retained') || (count(row.retained) && row.retained <= row.repeat_accounts))
      && row.repeat_accounts <= row.accounts && row.accounts + row.repeat_accounts <= row.actions);
}

function validOperators(row, total) {
  return fields(row, ['claims', 'attributed', 'verified', 'channels'])
    && [row.claims, row.attributed, row.verified].every(count)
    && row.claims <= row.attributed && row.attributed <= total && row.verified <= total
    && fields(row.channels, channels) && Object.values(row.channels).every(count)
    && Object.values(row.channels).reduce((a, b) => a + b, 0) === total;
}

// No identifiers, URLs, arbitrary labels, or raw provider output enter the dashboard.
function validWindows(periods) {
  if (!fields(periods, ['month', 'week', 'prior', 'day']) || !Object.values(periods).every(validPeriod)) return false;
  const kept = periods.month?.other?.retained;
  return kept === undefined || kept <= Math.min(periods.week?.other?.accounts ?? 0, periods.prior?.other?.accounts ?? 0);
}

export function validAdoption(data, now = Date.now(), scopes) {
  return Boolean(fields(data, ['version', 'ownerRules', 'end', 'records', 'operators', 'sessions', 'portfolio', 'agentActivity'])
    && data.version === 1 && count(data.ownerRules) && data.ownerRules > 0 && data.end === today(now)
    && fields(data.records, products) && Object.keys(data.records).length
    && Object.values(data.records).every(validWindows)
    && (!Object.hasOwn(data, 'sessions') || (fields(data.sessions, sessionScopes)
      && Object.values(data.sessions).every(validWindows)))
    && validSignals(data, scopes ?? (data.portfolio ? catalogIds() : []))
    && (!Object.hasOwn(data, 'operators') || validOperators(data.operators, data.records.karte?.month?.agent?.actions ?? 0)));
}

export function readAdoption() {
  try {
    const data = JSON.parse(readFileSync(cache, 'utf8'));
    return validAdoption(data) ? data : null;
  } catch { return null; }
}

// Installed only by the local operator. No HTTP parameters, shell, or credentials.
export async function refreshAdoption(force = false) {
  if (!existsSync(provider)) return null;
  const previous = readAdoption();
  if (!force && previous) return previous;
  for (const path of [directory, provider]) {
    const file = lstatSync(path);
    if (file.isSymbolicLink() || file.uid !== process.getuid() || (file.mode & 0o022)
        || (path === provider && !file.isFile())) throw new Error('Unsafe adoption provider');
  }
  const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-IB', provider],
    { timeout: 300000, maxBuffer: 128 * 1024 });
  const data = JSON.parse(stdout);
  if (data?.portfolio && !catalogIds().length) throw new Error('Active portfolio catalog unavailable');
  if (!validAdoption(data)) throw new Error('Invalid account aggregate');
  const temp = cache + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  renameSync(temp, cache);
  return data;
}

export function adoptionObservations(projects, data, now = Date.now()) {
  const active = new Set(projects.filter(isCurrentPortfolioProject).map(p => p.id));
  const known = catalogIds();
  if (!validAdoption(data, now, known.length ? known : [...active])) return [];
  const observedAt = new Date(data.end + 'T00:00:00+05:30').toISOString();
  const window = new Date(Date.parse(observedAt) - 30 * day).toISOString() + ' to ' + observedAt;
  const result = signalObservations(active, data, observedAt, window);
  for (const [scope, periods] of Object.entries(data.records)) {
    const projectId = games.includes(scope) ? 'web-playables' : scope;
    if (!active.has(projectId)) continue;
    const prefix = scope === projectId ? '' : scope + ' · ';
    function add(id, label, value, unit = 'events') {
      if (!count(value)) return;
      result.push({ projectId, id: 'adoption-' + scope + '-' + id, source: 'usage', unit,
        label: prefix + label, value, observedAt, window: observationWindow(id, observedAt, window), status: 'available', qualification: 'proxy',
        gap: 'Completed IST dates. Known owner logins excluded from verified accounts. Accounts can overlap. Operator claims and discovery are self-reported. Retained saves can include autosaves.' });
    }
    const month = periods.month ?? {};
    add('accounts', 'Verified non-owner accounts', month.other?.accounts, 'users');
    add('repeat', 'Accounts active on multiple dates', month.other?.repeat_accounts, 'users');
    add('prior', 'Verified accounts in earlier week', periods.prior?.other?.accounts, 'users');
    add('latest', 'Verified accounts in latest week', periods.week?.other?.accounts, 'users');
    if (periods.prior?.other?.accounts) add('retained', 'Verified accounts in both weeks', month.other?.retained, 'users');
    add('actions', prefix ? 'Verified account retained saves' : 'Verified account actions', month.other?.actions);
    add('agent', 'Agent profiles', month.agent?.actions);
    add('owner', 'Excluded owner actions', month.owner?.actions);
    add('fixture', 'Excluded test actions', month.fixture?.actions);
    add('unknown', 'Unclassified actions', month.unknown?.actions);
    if (scope === 'karte' && data.operators) {
      add('claims', 'Recognized operator claims', data.operators.claims);
      add('attributed', 'Profiles under recognized claims', data.operators.attributed);
      add('verified', 'Domain-verified agent profiles', data.operators.verified);
      for (const [channel, value] of Object.entries(data.operators.channels)) {
        add('channel-' + channel, 'Agent profiles by discovery · ' + channel, value);
      }
    }
  }
  return result;
}
