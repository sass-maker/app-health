const PAGE_SIZE_MAX = 50;
const OFFSET_MAX = 10_000;
const DOMAIN_FRESHNESS_MS = 7 * 24 * 60 * 60 * 1000;
const CLOCK_TOLERANCE_MS = 5 * 60 * 1000;
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,79}$/u;
const PROTOCOL_VERSION = '2025-06-18';
const LOCAL_SERVER={
  name:'site-health-local-operator',version:'0.1.0',local:true,
  instructions:'Read-only Site Health operator views through fixed local loopback routes. Results contain explicit allowlisted summaries only; owner notes, evidence detail, paths, credentials, and mutation controls are not exposed.',
  errorMessage:'Local Site Health dashboard request failed.',
};

const pageProperties = {
  limit: { type: 'integer', minimum: 1, maximum: PAGE_SIZE_MAX, description: `Maximum rows to return (1-${PAGE_SIZE_MAX}); defaults to 20.` },
  offset: { type: 'integer', minimum: 0, maximum: OFFSET_MAX, description: `Zero-based offset; defaults to 0 and is capped at ${OFFSET_MAX}.` },
};

const TOOL_DEFINITIONS = [
  {
    name: 'list_project_readiness',
    title: 'List project readiness',
    description: 'List bounded current-project readiness summaries with scores and coverage. scores.product.measurementCompletion is checklist completion (0–100 or null).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        query: { type: 'string', maxLength: 100, description: 'Optional substring filter for project id or name.' },
        ...pageProperties,
      },
    },
  },
  {
    name: 'get_project_readiness',
    title: 'Get project readiness',
    description: 'Look up one current project by its exact canonical project id; returns scores and coverage. scores.product.measurementCompletion is checklist completion (0–100 or null).',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project_id'],
      properties: { project_id: { type: 'string', pattern: PROJECT_ID.source, description: 'Exact canonical project id.' } },
    },
  },
  {
    name: 'list_project_collections',
    title: 'List project collections',
    description: 'List bounded root-brand collections and their canonical project ids.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        project_id: { type: 'string', pattern: PROJECT_ID.source, description: 'Optional exact project id; returns collections containing it.' },
        ...pageProperties,
      },
    },
  },
  {
    name: 'list_domain_outcomes',
    title: 'List domain outcomes',
    description: 'List bounded domain-rating observations, optionally filtered by exact project id or domain.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        project_id: { type: 'string', pattern: PROJECT_ID.source, description: 'Optional exact canonical project id.' },
        domain: { type: 'string', maxLength: 253, description: 'Optional exact domain filter.' },
        ...pageProperties,
      },
    },
  },
].map((tool) => ({
  ...tool,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}));

function string(value, max = 160) {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

function timestamp(value) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/u.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, , offsetHour = '00', offsetMinute = '00'] = match;
  const calendar = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (calendar.getUTCFullYear() !== Number(year) || calendar.getUTCMonth() !== Number(month) - 1
    || calendar.getUTCDate() !== Number(day) || Number(hour) > 23 || Number(minute) > 59
    || Number(second) > 59 || Number(offsetHour) > 23 || Number(offsetMinute) > 59) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function countMap(value) {
  const allowed = new Set(['current', 'stale', 'missing', 'invalid', 'retained', 'exempt']);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter(([key, count]) => allowed.has(key) && Number.isSafeInteger(count) && count >= 0));
}

function scoreSummary(value) {
  const score = value && typeof value === 'object' ? value : {};
  const allowedStatuses = new Set(['applicable', 'unknown', 'exempt', 'assessed', 'not-assessed']);
  return {
    score: finiteNumber(score.score),
    total: finiteNumber(score.total),
    ...(score.qualified === undefined ? {} : { qualified: finiteNumber(score.qualified) }),
    ...(score.level === undefined ? {} : { level: finiteNumber(score.level) }),
    ...(score.status === undefined ? {} : { status: allowedStatuses.has(score.status) ? score.status : null }),
    ...(score.verified === undefined ? {} : { verified: finiteNumber(score.verified) }),
    ...(score.assessed === undefined ? {} : { assessed: finiteNumber(score.assessed) }),
    ...(score.applicable === undefined ? {} : { applicable: finiteNumber(score.applicable) }),
  };
}

function projectSummary(project) {
  const completion = project?.scores?.product?.measurementCompletion;
  const scores = project?.scores && typeof project.scores === 'object' ? project.scores : {};
  return {
    id: string(project?.id, 80),
    name: string(project?.name, 120),
    form: string(project?.form, 80),
    platforms: Array.isArray(project?.platforms)
      ? project.platforms.filter((item) => typeof item === 'string').slice(0, 10).map((item) => item.slice(0, 80))
      : [],
    priority: ['P0', 'P1', 'P2', 'P3', 'P4'].includes(project?.priority) ? project.priority : null,
    priorityApplicable: typeof project?.priorityApplicable === 'boolean' ? project.priorityApplicable : null,
    revision: Number.isSafeInteger(project?.revision) && project.revision >= 0 ? project.revision : null,
    updatedAt: timestamp(project?.updatedAt),
    scores: {
      product: {
        effort: scoreSummary(scores.product?.effort),
        results: scoreSummary(scores.product?.results),
        measurementCompletion: Number.isInteger(completion) && completion >= 0 && completion <= 100 ? completion : null,
      },
      growth: {
        effort: scoreSummary(scores.growth?.effort),
        results: scoreSummary(scores.growth?.results),
      },
    },
    measurementCoverage: countMap(project?.measurementCoverage),
  };
}

function collectionSummary(collection) {
  return {
    id: string(collection?.id, 100),
    name: string(collection?.name, 120),
    rootDomain: string(collection?.rootDomain, 253),
    priority: ['P0', 'P1', 'P2', 'P3', 'P4'].includes(collection?.priority) ? collection.priority : null,
    projectIds: Array.isArray(collection?.projectIds)
      ? collection.projectIds.filter((id) => typeof id === 'string' && PROJECT_ID.test(id)).slice(0, 40)
      : [],
  };
}

function domainOutcomeSummary(row) {
  const signal = row?.signal && typeof row.signal === 'object' ? row.signal : {};
  const status = ['fresh', 'stale', 'invalid', 'unavailable', 'retained', 'unknown', 'not-measured'].includes(row?.status)
    ? row.status : 'unknown';
  return {
    domain: string(row?.domain, 253),
    projects: Array.isArray(row?.projects)
      ? row.projects.slice(0, 40).map((project) => ({
          id: string(project?.id ?? project?.projectId, 80),
          name: string(project?.name, 120),
        }))
      : [],
    provider: string(row?.provider, 80),
    status,
    observedAt: timestamp(row?.observedAt),
    signal: {
      label: string(signal.label, 100),
      value: finiteNumber(signal.value),
      observedAt: timestamp(signal.observedAt),
      series: Array.isArray(signal.series)
        ? signal.series.slice(-12).map((point) => ({
            observedAt: timestamp(point?.observedAt),
            value: finiteNumber(point?.value),
          }))
        : [],
    },
  };
}

function toolReply(data) {
  const text = JSON.stringify(data);
  return {
    content: [{ type: 'text', text }],
    structuredContent: data,
  };
}

function inputError(message) {
  return Object.assign(new Error(message), { code: 'INVALID_TOOL_ARGUMENTS' });
}

function requirePageContract(payload, args, label) {
  const total = payload?.total;
  const items = payload?.items;
  const accessibleTotal = Number.isSafeInteger(total) && total >= 0 ? Math.min(total, OFFSET_MAX + 1) : 0;
  if (!Array.isArray(items) || !Number.isSafeInteger(total) || total < 0
    || payload.offset !== args.offset || payload.limit !== args.limit
    || items.length !== Math.min(args.limit, Math.max(0, accessibleTotal - args.offset))
    || (payload.truncated !== undefined && typeof payload.truncated !== 'boolean')
    || (payload.truncated === true) !== (total > OFFSET_MAX + 1)) {
    throw new Error(`${label} response did not match the requested page.`);
  }
  const expectedNext = args.offset + items.length < accessibleTotal ? args.offset + items.length : null;
  if (payload.nextOffset !== expectedNext) throw new Error(`${label} response had invalid pagination.`);
  return items;
}

function requireProjectRow(project) {
  if (!project || typeof project !== 'object' || typeof project.id !== 'string' || !PROJECT_ID.test(project.id) || typeof project.name !== 'string') {
    throw new Error('Readiness response contained an invalid project row.');
  }
}

function requireDomainContract(payload, args, items) {
  const source = payload?.sourceStatus;
  if (payload.family !== 'domains' || !source || typeof source !== 'object'
    || !['fresh', 'stale'].includes(source.state)
    || !['running', 'succeeded', 'failed', 'unavailable', 'unknown'].includes(source.refreshState)
    || !Number.isSafeInteger(source.resultCount) || source.resultCount < 0 || source.resultCount > payload.total) {
    throw new Error('Domain outcome response contained invalid source metadata.');
  }
  const sourceObservedAt = timestamp(source.observedAt);
  const generatedAt = timestamp(payload.generatedAt);
  if ((source.resultCount === 0) !== (sourceObservedAt === null)
    || (source.resultCount === 0 && source.observedAt !== null)
    || (source.observedAt != null && sourceObservedAt === null)
    || (source.refreshLastSuccessAt != null && !timestamp(source.refreshLastSuccessAt))
    || (source.state === 'fresh' && source.resultCount === 0)
    || (source.refreshFailureCode !== undefined && (source.refreshFailureCode !== 'REFRESH_ABANDONED' || source.refreshState !== 'failed'))) {
    throw new Error('Domain outcome response contained contradictory freshness metadata.');
  }
  if (sourceObservedAt && generatedAt) {
    const age = Date.parse(generatedAt) - Date.parse(sourceObservedAt);
    if (age < -CLOCK_TOLERANCE_MS || (source.state === 'fresh') !== (age <= DOMAIN_FRESHNESS_MS)) {
      throw new Error('Domain outcome freshness did not match its observation time.');
    }
  } else if (source.state === 'fresh') {
    throw new Error('Fresh domain source metadata requires valid timestamps.');
  }
  let pageMeasured = 0;
  for (const row of items) {
    if (typeof row?.domain !== 'string' || !row.domain || row.domain.length > 253
      || (args.domain && row.domain.toLocaleLowerCase() !== args.domain.toLocaleLowerCase())
      || (args.project_id && !row.projects?.some((project) => (project.id ?? project.projectId) === args.project_id))) {
      throw new Error('Domain outcome response did not match the requested filters.');
    }
    const signal = row.signal;
    if (row.status === 'not-measured') {
      if (!signal || typeof signal !== 'object' || signal.value !== null || signal.observedAt !== null
        || !Array.isArray(signal.series) || signal.series.length !== 0) {
        throw new Error('Unmeasured domain row contained measurement values.');
      }
      if (row.observedAt != null) throw new Error('Unmeasured domain row contained an observation date.');
      continue;
    }
    if (!['fresh', 'stale'].includes(row.status) || !signal || typeof signal !== 'object'
      || typeof signal.value !== 'number' || !Number.isFinite(signal.value) || signal.value < 0 || signal.value > 100
      || !timestamp(row.observedAt) || !timestamp(signal.observedAt)
      || Date.parse(signal.observedAt) !== Date.parse(row.observedAt) || !Array.isArray(signal.series) || !signal.series.length) {
      throw new Error('Measured domain row contained invalid values.');
    }
    let previous = Number.NEGATIVE_INFINITY;
    for (const point of signal.series) {
      const time = timestamp(point?.observedAt);
      if (!time || typeof point.value !== 'number' || !Number.isFinite(point.value) || point.value < 0 || point.value > 100
        || Date.parse(time) < previous) throw new Error('Domain history contained invalid measurements.');
      previous = Date.parse(time);
    }
    const latest = signal.series.at(-1);
    if (latest.value !== signal.value || Date.parse(latest.observedAt) !== Date.parse(signal.observedAt)) throw new Error('Domain headline did not match its history.');
    pageMeasured += 1;
  }
  if (pageMeasured > source.resultCount
    || (args.offset === 0 && items.length === payload.total && pageMeasured !== source.resultCount)) {
    throw new Error('Domain source count did not cover the returned measurements.');
  }
}

function objectArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw inputError('Tool arguments must be an object.');
  return args;
}

function rejectUnknownKeys(args, allowed) {
  if (Object.keys(args).some((key) => !allowed.includes(key))) throw inputError('Tool arguments contain an unsupported field.');
}

function optionalText(value, name, max, { trim = false } = {}) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw inputError(`${name} must be a string.`);
  if (value.length > max) throw inputError(`${name} exceeds the ${max}-character limit.`);
  return trim ? value.trim() : value;
}

function projectId(value, name = 'project_id') {
  const normalized = optionalText(value, name, 80);
  if (normalized !== undefined && !PROJECT_ID.test(normalized)) throw inputError(`${name} must be a canonical project id.`);
  return normalized;
}

function pageArgs(args) {
  const limit = args.limit === undefined ? 20 : args.limit;
  const offset = args.offset === undefined ? 0 : args.offset;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_SIZE_MAX) throw inputError(`limit must be an integer from 1 to ${PAGE_SIZE_MAX}.`);
  if (!Number.isInteger(offset) || offset < 0 || offset > OFFSET_MAX) throw inputError(`offset must be an integer from 0 to ${OFFSET_MAX}.`);
  return { limit, offset };
}

function validateArgs(name, input) {
  const args = objectArgs(input ?? {});
  if (name === 'list_project_readiness') {
    rejectUnknownKeys(args, ['query', 'limit', 'offset']);
    const query = optionalText(args.query, 'query', 100, { trim: true });
    return { query, ...pageArgs(args) };
  }
  if (name === 'get_project_readiness') {
    rejectUnknownKeys(args, ['project_id']);
    const id = projectId(args.project_id);
    if (!id) throw inputError('project_id is required.');
    return { project_id: id };
  }
  if (name === 'list_project_collections') {
    rejectUnknownKeys(args, ['project_id', 'limit', 'offset']);
    return { project_id: projectId(args.project_id), ...pageArgs(args) };
  }
  if (name === 'list_domain_outcomes') {
    rejectUnknownKeys(args, ['project_id', 'domain', 'limit', 'offset']);
    return {
      project_id: projectId(args.project_id),
      domain: optionalText(args.domain, 'domain', 253, { trim: true }),
      ...pageArgs(args),
    };
  }
  throw inputError('Unknown Site Health tool.');
}

async function executeTool(name,input,readImpl,requestOptions,server) {
  try {
    const args = validateArgs(name, input);
    if (name === 'list_project_readiness') {
      const payload = await readImpl(name,args,requestOptions);
      const items = requirePageContract(payload, args, 'Readiness');
      items.forEach(requireProjectRow);
      if (args.query && items.some((project) => project.queryMatched !== true)) {
        throw new Error('Readiness response did not match the requested query.');
      }
      return toolReply({
        generatedAt: timestamp(payload.generatedAt),
        total: finiteNumber(payload.total), offset: finiteNumber(payload.offset), limit: finiteNumber(payload.limit),
        nextOffset: finiteNumber(payload.nextOffset), truncated: payload.truncated === true, items: items.map(projectSummary),
      });
    }
    if (name === 'get_project_readiness') {
      const payload = await readImpl(name,args,requestOptions);
      const project = payload?.project;
      if (!payload || typeof payload.found !== 'boolean') throw new Error('Readiness response did not contain a project result.');
      if (!payload.found) {
        if (project != null) throw new Error('Readiness response had inconsistent lookup fields.');
        return toolReply({ found: false, project_id: args.project_id, generatedAt: timestamp(payload.generatedAt) });
      }
      requireProjectRow(project);
      if (project.id !== args.project_id) throw new Error('Readiness response did not match the requested project.');
      return toolReply({
        found: true,
        generatedAt: timestamp(payload.generatedAt),
        project: projectSummary(project),
      });
    }
    if (name === 'list_project_collections') {
      const payload = await readImpl(name,args,requestOptions);
      const items = requirePageContract(payload, args, 'Project collection');
      if (items.some((collection) => !collection || typeof collection.id !== 'string' || typeof collection.name !== 'string'
        || !Array.isArray(collection.projectIds) || (args.project_id && !collection.projectIds.includes(args.project_id)))) {
        throw new Error('Project collection response contained invalid rows.');
      }
      return toolReply({
        total: finiteNumber(payload.total), offset: finiteNumber(payload.offset), limit: finiteNumber(payload.limit),
        nextOffset: finiteNumber(payload.nextOffset), truncated: payload.truncated === true, items: items.map(collectionSummary),
      });
    }
    const payload = await readImpl(name,args,requestOptions);
    const items = requirePageContract(payload, args, 'Domain outcome');
    requireDomainContract(payload, args, items);
    const rows = items.map(domainOutcomeSummary);
    return toolReply({
      family: 'domains',
      sourceStatus: {
        state: ['fresh', 'stale'].includes(payload.sourceStatus?.state) ? payload.sourceStatus.state : 'unknown',
        refreshState: ['running', 'succeeded', 'failed', 'unavailable'].includes(payload.sourceStatus?.refreshState) ? payload.sourceStatus.refreshState : 'unknown',
        ...(payload.sourceStatus?.refreshFailureCode === 'REFRESH_ABANDONED' ? { refreshFailureCode: 'REFRESH_ABANDONED' } : {}),
        cadence: string(payload.sourceStatus?.cadence, 40),
        observedAt: timestamp(payload.sourceStatus?.observedAt),
        refreshLastSuccessAt: timestamp(payload.sourceStatus?.refreshLastSuccessAt),
        resultCount: finiteNumber(payload.sourceStatus?.resultCount),
      },
      generatedAt: timestamp(payload.generatedAt),
      total: finiteNumber(payload.total), offset: finiteNumber(payload.offset), limit: finiteNumber(payload.limit), truncated: payload.truncated === true,
      nextOffset: finiteNumber(payload.nextOffset), items: rows,
    });
  } catch (error) {
    const known = error?.code === 'INVALID_TOOL_ARGUMENTS' || server.local&&/^Local (Site Health|dashboard)/u.test(error?.message ?? '');
    const message = known ? error.message : server.errorMessage;
    return { isError: true, content: [{ type: 'text', text: message }] };
  }
}

export function validRequestId(value) {
  return (typeof value === 'string' && value.length <= 256) || Number.isSafeInteger(value);
}

export function protocolError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export async function handleMcpRpcMessage(message,readImpl,requestOptions={},server=LOCAL_SERVER) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    return protocolError(null, -32600, 'Invalid JSON-RPC request.');
  }
  const hasId = Object.hasOwn(message, 'id');
  const id = message.id;
  if (hasId && !validRequestId(id)) {
    return protocolError(null, -32600, 'Invalid JSON-RPC id.');
  }
  if (typeof message.method !== 'string' || !message.method) return protocolError(hasId ? id : null, -32600, 'Invalid JSON-RPC method.');
  if (Object.hasOwn(message, 'params') && (!message.params || typeof message.params !== 'object' || Array.isArray(message.params))) {
    return hasId ? protocolError(id, -32602, 'Invalid method parameters.') : undefined;
  }
  const params = message.params ?? {};
  if (!hasId) {
    return undefined;
  }
  if (message.method.startsWith('notifications/')) return protocolError(id, -32600, 'Notifications must not include an id.');
  if (message.method === 'initialize') {
    if (typeof params.protocolVersion !== 'string' || !params.capabilities || typeof params.capabilities !== 'object' || Array.isArray(params.capabilities)
      || !params.clientInfo || typeof params.clientInfo !== 'object' || Array.isArray(params.clientInfo)
      || typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') {
      return protocolError(id, -32602, 'Invalid initialize parameters.');
    }
    const requested = params.protocolVersion;
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: requested === PROTOCOL_VERSION ? requested : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo:{name:server.name,version:server.version},
        instructions:server.instructions,
      },
    };
  }
  if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
  if (message.method === 'tools/call') {
    const name = params.name;
    if (Object.hasOwn(params, 'arguments') && (!params.arguments || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
      return protocolError(id, -32602, 'Tool arguments must be an object.');
    }
    const args = Object.hasOwn(params, 'arguments') ? params.arguments : {};
    if (typeof name !== 'string' || !TOOL_DEFINITIONS.some((tool) => tool.name === name)) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool name.' } };
    }
    const result = await executeTool(name,args,readImpl,requestOptions,server);
    return { jsonrpc: '2.0', id, result };
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found.' } };
}

