const count = n => Number.isSafeInteger(n) && n >= 0;
const fields = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(key => keys.includes(key));
const reach = ['browsers', 'repeat_browsers', 'previous_browsers', 'latest_browsers', 'retained_browsers'];
const metrics = [...reach, 'api_requests', 'api_errors', 'mcp_requests', 'mcp_errors',
  'daily_actions', 'live_connections', 'mcp_environment'];
export const sessionScopes = ['app-health', 'calorie', 'saas-maker'];

export function validSignals(data, scopes) {
  if (Object.hasOwn(data, 'agentActivity')) {
    const row = data.agentActivity;
    const keys = ['observed', 'profiles', 'views', 'interactions'];
    if (!fields(row, keys) || !keys.every(k => count(row[k]))
      || row.profiles > row.observed || row.interactions + row.views > row.observed) return false;
  }
  if (!Object.hasOwn(data, 'portfolio')) return true;
  return fields(data.portfolio, scopes) && Object.values(data.portfolio).every(row => {
    if (!fields(row, metrics) || !count(row.live_connections) || !Object.values(row).every(count)) return false;
    for (const kind of ['api', 'mcp']) {
      const requests = row[kind + '_requests'], errors = row[kind + '_errors'];
      if ((requests !== undefined || errors !== undefined)
        && (!count(requests) || !count(errors) || errors > requests || (kind === 'mcp' && row.mcp_environment !== 1))) return false;
    }
    if (!reach.some(k => k in row)) return true;
    return reach.every(k => count(row[k])) && row.retained_browsers <= Math.min(row.previous_browsers,
      row.latest_browsers, row.repeat_browsers) && Math.max(row.repeat_browsers,
      row.latest_browsers + row.previous_browsers - row.retained_browsers) <= row.browsers;
  });
}

export function observationWindow(id, end, fallback) {
  const offset = days => new Date(Date.parse(end) - days * 86400000).toISOString();
  if (id === 'prior' || id === 'prior-browser') return offset(14) + ' to ' + offset(7);
  if (id === 'latest' || id === 'latest-browser') return offset(7) + ' to ' + end;
  if (id === 'retained' || id === 'retained-browser') return offset(14) + ' to ' + end;
  return fallback;
}

export function signalObservations(active, data, observedAt, window) {
  const result = [];
  const daily = new Date(Date.parse(observedAt) - 86400000).toISOString() + ' to ' + observedAt;
  for (const projectId of active) {
    function add(id, label, value, gap, unit = 'events', period = window) {
      if (!count(value)) return;
      result.push({ projectId, id: 'adoption-' + projectId + '-' + id, source: 'usage', unit, label,
        value, observedAt, window: observationWindow(id, observedAt, period), status: 'available', qualification: 'proxy', gap });
    }
    const row = data.portfolio?.[projectId] ?? {};
    const note = 'Retained product-scoped browser records. Partial coverage. Owner and automated activity may remain.';
    add('reach', 'Observed browsers', row.browsers, note, 'browsers');
    add('repeat-browser', 'Browsers active on multiple dates', row.repeat_browsers, note, 'browsers');
    add('prior-browser', 'Browsers in the earlier week', row.previous_browsers, note, 'browsers');
    add('latest-browser', 'Browsers in the latest week', row.latest_browsers, note, 'browsers');
    add('retained-browser', 'Browsers in both weeks', row.retained_browsers, note, 'browsers');
    add('receipt', 'Daily action receipt', row.daily_actions, 'All actors. Includes verified zero totals.', 'events', daily);
    add('connections', 'Active live payment connections', row.live_connections,
      'Connection count only. A missing connection leaves provider revenue unknown.', 'checks', observedAt);
    for (const kind of ['api', 'mcp']) {
      const scope = kind === 'mcp' ? 'MCP environment' : 'Production';
      for (const metric of ['requests', 'errors']) {
        add(kind + '-' + metric, scope + ' ' + metric, row[kind + '_' + metric],
          'Retained unsampled minute buckets. Requests can include automation and retries.', 'events', daily);
      }
    }
    const sessions = data.sessions?.[projectId]?.month?.other;
    const caveat = 'Retained verified sign-ins excluding known owner accounts. Logouts and expiry can remove evidence.';
    add('logins', 'Recorded sign-ins', sessions?.actions, caveat);
    add('signed-in', 'Accounts with recorded sign-ins', sessions?.accounts, caveat, 'users');
    if (projectId === 'karte') {
      const limit = 'All published agent profiles. Views and contact or outbound actions may include automated or owner activity.';
      add('agent-views', 'Agent profile views', data.agentActivity?.views, limit);
      add('agent-interactions', 'Agent profile interactions', data.agentActivity?.interactions, limit);
    }
  }
  return result;
}

// Keep mixed reach and verified actions in separate columns. A missing receipt is never zero.
export function portfolioText(data) {
  const { end, portfolio, records, sessions } = data;
  if (!portfolio) throw new Error('Portfolio source unavailable');
  const start = new Date(Date.parse(end) - 30 * 86400000).toISOString().slice(0, 10);
  const lines = [
    '# Fleet adoption',
    '',
    start + ' through ' + end + ' (exclusive), IST. Accounts exclude configured owner logins. Products overlap.',
    'Both weeks counts accounts active in each of the latest two complete seven-day periods. Repeat means multiple dates in 30 days.',
    'Browsers include owner and anonymous activity. API and MCP count retained requests for the last day. Receipts include all actors.',
    'A dash means unavailable or no qualifying evidence. Only confirmed daily totals show zero actions.',
    '',
    '| Project | Accounts | Repeat | Both weeks / earlier week | Actions | Sign-in accounts only | Browsers | API | MCP | Daily receipt |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  const ids = [...new Set([...Object.keys(portfolio), ...Object.keys(records), ...Object.keys(sessions ?? {})])].sort();
  for (const id of ids) {
    const p = portfolio[id] ?? {};
    const month = records[id]?.month?.other;
    const prior = records[id]?.prior?.other?.accounts;
    const cohort = prior && count(month?.retained) ? month.retained + ' / ' + prior : null;
    const columns = [id, month?.accounts, month?.repeat_accounts, cohort, month?.actions,
      sessions?.[id]?.month?.other?.accounts, p.browsers, p.api_requests, p.mcp_requests, p.daily_actions];
    lines.push('| ' + columns.map(n => n ?? '—').join(' | ') + ' |');
  }
  const links = Object.values(portfolio).reduce((sum, row) => sum + row.live_connections, 0);
  lines.push('', 'Active live payment connections counted across projects · ' + links +
    '. Revenue and paid conversion require separate provider evidence.');
  const agents = records.karte?.month?.agent?.actions;
  if (agents) lines.push('', 'Karte agent profiles · ' + agents + '. Recognized operator claims · ' +
    (data.operators?.claims ?? 'unknown') + '. Domain-verified profiles · ' + (data.operators?.verified ?? 'unknown') + '.');
  if (data.agentActivity) lines.push('', 'All published agent profiles · ' + data.agentActivity.views +
    ' recorded views and ' + data.agentActivity.interactions + ' interactions. May include automation and owner activity.');
  lines.push('', 'Game actions are retained save versions and may include autosaves. Sign-in counts cannot establish product use.');
  return lines.join('\n');
}
