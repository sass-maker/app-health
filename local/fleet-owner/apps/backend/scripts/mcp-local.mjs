#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';

const DASHBOARD_ORIGIN = 'http://127.0.0.1:4187';
const LOCAL_MCP_PATH = '/v1/metric-runs/site-health-local-mcp-v1';
const PAGE_SIZE_MAX = 50;
const OFFSET_MAX = 10_000;
const RESPONSE_BYTES_MAX = 2 * 1024 * 1024;
const REQUEST_LINE_BYTES_MAX = 1024 * 1024;
const DOMAIN_FRESHNESS_MS = 7 * 24 * 60 * 60 * 1000;
const CLOCK_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_IN_FLIGHT_REQUESTS = 32;
const MAX_PENDING_REQUESTS = 128;
const MAX_QUEUED_RESPONSES = 64;
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,79}$/u;
const PROTOCOL_VERSION = '2025-06-18';

const pageProperties = {
  limit: { type: 'integer', minimum: 1, maximum: PAGE_SIZE_MAX, description: `Maximum rows to return (1-${PAGE_SIZE_MAX}); defaults to 20.` },
  offset: { type: 'integer', minimum: 0, maximum: OFFSET_MAX, description: `Zero-based offset; defaults to 0 and is capped at ${OFFSET_MAX}.` },
};

const TOOL_DEFINITIONS = [
  {
    name: 'list_project_readiness',
    title: 'List project readiness',
    description: 'List bounded current-project readiness summaries with aggregate score and measurement coverage counts.',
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
    description: 'Look up one current project by its exact canonical project id; returns aggregate scores and coverage counts only.',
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

export function directLoopbackGet(url, requestImpl = httpRequest, { signal, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const options = {
      protocol: 'http:', hostname: '127.0.0.1', port: 4187,
      path: `${url.pathname}${url.search}`, method: 'GET', agent: false,
      headers: { accept: 'application/json' },
      ...(signal ? { signal } : {}),
    };
    let deadline;
    const request = requestImpl(options, (response) => {
      const chunks = [];
      let bytes = 0;
      response.on('error', fail);
      const declaredBytes = Number(response.headers['content-length']);
      if (Number.isFinite(declaredBytes) && declaredBytes > RESPONSE_BYTES_MAX) {
        request.destroy(new Error('Local dashboard response exceeded the 2 MiB limit.'));
        return;
      }
      response.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > RESPONSE_BYTES_MAX) {
          request.destroy(new Error('Local dashboard response exceeded the 2 MiB limit.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => finish(() => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') })));
    });
    const cleanup = () => {
      if (deadline) clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (complete) => {
      if (settled) return;
      settled = true;
      cleanup();
      complete();
    };
    const fail = (error) => finish(() => reject(error));
    const onAbort = () => request.destroy(Object.assign(new Error('Local dashboard request cancelled.'), { code: 'ABORT_ERR' }));
    request.setTimeout(5_000, () => request.destroy(new Error('Local dashboard request timed out.')));
    request.on('error', fail);
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    deadline = setTimeout(() => request.destroy(new Error('Local dashboard request exceeded its overall deadline.')), timeoutMs);
    request.end();
  });
}

async function readLocal(tool, args, getImpl = directLoopbackGet, requestOptions = {}) {
  const url = new URL(LOCAL_MCP_PATH, DASHBOARD_ORIGIN);
  url.searchParams.set('tool', tool);
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  if (url.origin !== DASHBOARD_ORIGIN || url.pathname !== LOCAL_MCP_PATH) {
    throw new Error('Unsupported local dashboard route.');
  }
  const response = getImpl === directLoopbackGet
    ? await getImpl(url, httpRequest, requestOptions)
    : await getImpl(url, requestOptions);
  if (response.status === 404) throw new Error('Local dashboard does not support the versioned MCP read contract. Restart Site Health with the current backend.');
  if (response.status < 200 || response.status >= 300) throw new Error(`Local Site Health dashboard returned HTTP ${response.status}.`);
  if (response.headers?.['x-site-health-local-mcp-contract'] !== 'site-health.local-mcp.v1'
    || response.headers?.['x-site-health-projection-persistence'] !== 'disabled') {
    throw new Error('Local dashboard did not confirm the versioned non-persisting MCP contract.');
  }
  const text = response.text;
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > RESPONSE_BYTES_MAX) {
    throw new Error('Local dashboard response exceeded the 2 MiB limit.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Local Site Health dashboard returned invalid JSON.');
  }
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
  const normalized = trim ? value.trim() : value;
  if (normalized.length > max) throw inputError(`${name} exceeds the ${max}-character limit.`);
  return normalized;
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

async function executeTool(name, input, getImpl = directLoopbackGet, requestOptions = {}) {
  try {
    const args = validateArgs(name, input);
    if (name === 'list_project_readiness') {
      const payload = await readLocal(name, args, getImpl, requestOptions);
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
      const payload = await readLocal(name, args, getImpl, requestOptions);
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
      const payload = await readLocal(name, args, getImpl, requestOptions);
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
    const payload = await readLocal(name, args, getImpl, requestOptions);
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
    const known = error?.code === 'INVALID_TOOL_ARGUMENTS' || /^Local (Site Health|dashboard)/u.test(error?.message ?? '');
    const message = known ? error.message : 'Local Site Health dashboard request failed.';
    return { isError: true, content: [{ type: 'text', text: message }] };
  }
}

function validRequestId(value) {
  return (typeof value === 'string' && value.length <= 256) || Number.isSafeInteger(value);
}

function protocolError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export async function handleRpcMessage(message, getImpl = directLoopbackGet, requestOptions = {}) {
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
        serverInfo: { name: 'site-health-local-operator', version: '0.1.0' },
        instructions: 'Read-only Site Health operator views through fixed local loopback routes. Results contain explicit allowlisted summaries only; owner notes, evidence detail, paths, credentials, and mutation controls are not exposed.',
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
    const result = await executeTool(name, args, getImpl, requestOptions);
    return { jsonrpc: '2.0', id, result };
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found.' } };
}

async function writeLine(output, value, isOpen = () => true) {
  if (!isOpen() || output.destroyed || output.writable === false) return false;
  return new Promise((resolve) => {
    let settled = false;
    let returned = false;
    let writeDone = false;
    let drainDone = false;
    let errorTimer;
    const writeDeadline = setTimeout(() => finish(false), 10_000);
    const cleanup = () => {
      output.removeListener('drain', onDrain);
      output.removeListener('close', onClose);
      output.removeListener('finish', onClose);
      output.removeListener('error', onError);
      if (errorTimer) clearImmediate(errorTimer);
      clearTimeout(writeDeadline);
    };
    const finish = (success) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(success && isOpen() && !output.destroyed && output.writable !== false);
    };
    const complete = () => { if (returned && writeDone && drainDone) finish(true); };
    const onDrain = () => { drainDone = true; complete(); };
    const onClose = () => finish(false);
    const onError = () => finish(false);
    const onWrite = (error) => {
      if (error) {
        // Node may emit the corresponding error event on the next tick.
        errorTimer = setImmediate(() => finish(false));
        return;
      }
      writeDone = true;
      complete();
    };
    output.once('close', onClose);
    output.once('finish', onClose);
    output.once('error', onError);
    try {
      const accepted = output.write(`${JSON.stringify(value)}\n`, onWrite);
      returned = true;
      drainDone = accepted;
      if (!accepted) output.once('drain', onDrain);
      complete();
    } catch {
      finish(false);
    }
  });
}

function raceAbort(value, signal) {
  if (!signal) return Promise.resolve(value);
  if (signal.aborted) return Promise.reject(Object.assign(new Error('Request cancelled.'), { name: 'AbortError' }));
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const finish = (complete, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      complete(result);
    };
    const onAbort = () => finish(reject, Object.assign(new Error('Request cancelled.'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(value).then((result) => finish(resolve, result), (error) => finish(reject, error));
  });
}

export async function runStdio({ input = process.stdin, output = process.stdout, rpc = handleRpcMessage } = {}) {
  let pending = Buffer.alloc(0);
  let discarding = false;
  let outputOpen = !output.destroyed && output.writable !== false;
  const activeRequests = new Map();
  const requestTasks = new Set();
  const parseErrorTasks = new Set();
  const outputQueue = [];
  const outputSpaceWaiters = [];
  const pendingRequests = [];
  let inFlightRequests = 0;
  let outputWorker = null;
  const abortRequests = () => {
    for (const request of activeRequests.values()) request.controller.abort();
  };
  const settleQueuedOutput = () => {
    for (const queued of outputQueue.splice(0)) queued.resolve(false);
    for (const resolve of outputSpaceWaiters.splice(0)) resolve(false);
  };
  const stopOnOutputFailure = () => {
    if (!outputOpen) return;
    outputOpen = false;
    abortRequests();
    settleQueuedOutput();
    if (!input.destroyed && typeof input.destroy === 'function') input.destroy();
  };
  const enqueueResponse = async (response, signal) => {
    while (outputOpen && outputQueue.length >= MAX_QUEUED_RESPONSES) {
      const available = await new Promise((resolve) => outputSpaceWaiters.push(resolve));
      if (!available) return false;
    }
    if (!outputOpen || output.destroyed || output.writable === false || signal?.aborted) return false;
    const result = new Promise((resolve) => outputQueue.push({ response, resolve, signal }));
    if (!outputWorker) {
      outputWorker = (async () => {
        while (outputOpen && outputQueue.length) {
          const queued = outputQueue.shift();
          outputSpaceWaiters.shift()?.(true);
          if (queued.signal?.aborted) { queued.resolve(false); continue; }
          const written = await writeLine(output, queued.response, () => outputOpen);
          queued.resolve(written);
          if (!written) stopOnOutputFailure();
        }
        settleQueuedOutput();
      })().finally(() => {
        outputWorker = null;
        if (outputOpen && outputQueue.length) enqueueResponseWorker();
      });
    }
    return result;
  };
  const enqueueResponseWorker = () => {
    if (outputWorker || !outputOpen) return;
    outputWorker = (async () => {
      while (outputOpen && outputQueue.length) {
        const queued = outputQueue.shift();
        outputSpaceWaiters.shift()?.(true);
        if (queued.signal?.aborted) { queued.resolve(false); continue; }
        const written = await writeLine(output, queued.response, () => outputOpen);
        queued.resolve(written);
        if (!written) stopOnOutputFailure();
      }
      settleQueuedOutput();
    })().finally(() => {
      outputWorker = null;
      if (outputOpen && outputQueue.length) enqueueResponseWorker();
    });
  };
  const startRequest = (entry) => {
    if (entry.controller.signal.aborted) {
      if (entry.hasId && activeRequests.get(entry.id)?.controller === entry.controller) activeRequests.delete(entry.id);
      return;
    }
    inFlightRequests += 1;
    let task;
    task = (async () => {
      let response;
      try {
        response = await raceAbort(
          Promise.resolve().then(() => rpc(entry.message, directLoopbackGet, { signal: entry.controller.signal, timeoutMs: 10_000 })),
          entry.controller.signal,
        );
      } catch {
        if (!entry.controller.signal.aborted && outputOpen) response = protocolError(entry.hasId ? entry.id : null, -32603, 'Internal error.');
      }
      if (response && !entry.controller.signal.aborted && outputOpen) await enqueueResponse(response, entry.controller.signal);
    })().finally(() => {
      inFlightRequests -= 1;
      if (entry.hasId && activeRequests.get(entry.id)?.controller === entry.controller) activeRequests.delete(entry.id);
      requestTasks.delete(task);
      pumpPendingRequests();
    });
    requestTasks.add(task);
  };
  const pumpPendingRequests = () => {
    while (outputOpen && inFlightRequests < MAX_IN_FLIGHT_REQUESTS && pendingRequests.length) {
      const entry = pendingRequests.shift();
      startRequest(entry);
    }
  };
  const dispatch = (message) => {
    const hasId = message && typeof message === 'object' && Object.hasOwn(message, 'id') && validRequestId(message.id);
    const requestId = hasId ? message.id : undefined;
    if (hasId && activeRequests.has(requestId)) {
      return enqueueResponse(protocolError(requestId, -32600, 'A request with this id is already active.'));
    }
    if (inFlightRequests >= MAX_IN_FLIGHT_REQUESTS && pendingRequests.length >= MAX_PENDING_REQUESTS) {
      return hasId ? enqueueResponse(protocolError(requestId, -32000, 'Too many queued requests.')) : undefined;
    }
    const controller = new AbortController();
    const entry = { message, hasId, id: requestId, controller };
    if (hasId) activeRequests.set(requestId, entry);
    if (inFlightRequests >= MAX_IN_FLIGHT_REQUESTS) {
      pendingRequests.push(entry);
      return;
    }
    startRequest(entry);
  };
  output.on('error', stopOnOutputFailure);
  output.once('close', stopOnOutputFailure);
  output.once('finish', stopOnOutputFailure);
  try {
    if (!outputOpen) { stopOnOutputFailure(); return; }
    for await (const sourceChunk of input) {
      let chunk = sourceChunk;
      if (discarding) {
        const newline = chunk.indexOf(0x0a);
        if (newline === -1) continue;
        chunk = chunk.subarray(newline + 1);
        discarding = false;
      }
      const frame = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      let newline = frame.indexOf(0x0a, start);
      while (newline !== -1) {
        const line = frame.subarray(start, newline);
        start = newline + 1;
        if (line.length <= REQUEST_LINE_BYTES_MAX && line.length > 0) {
          let message;
          try {
            message = JSON.parse(line.toString('utf8'));
          } catch {
            // Excess malformed frames must not block valid requests or cancellation.
            if (parseErrorTasks.size < MAX_QUEUED_RESPONSES) {
              const task = enqueueResponse(protocolError(null, -32700, 'Parse error.'))
                .finally(() => parseErrorTasks.delete(task));
              parseErrorTasks.add(task);
            }
            newline = frame.indexOf(0x0a, start);
            continue;
          }
          if (message?.method === 'notifications/cancelled' && !Object.hasOwn(message, 'id')) {
            const params = message.params;
            if (message.jsonrpc === '2.0' && params && typeof params === 'object' && !Array.isArray(params) && validRequestId(params.requestId)) {
              const active = activeRequests.get(params.requestId);
              active?.controller.abort();
              const pendingIndex = pendingRequests.findIndex((entry) => entry.id === params.requestId);
              if (pendingIndex !== -1) pendingRequests.splice(pendingIndex, 1);
              if (active?.controller.signal.aborted) activeRequests.delete(params.requestId);
            }
          } else await dispatch(message);
        }
        newline = frame.indexOf(0x0a, start);
      }
      pending = frame.subarray(start);
      if (pending.length > REQUEST_LINE_BYTES_MAX) {
        pending = Buffer.alloc(0);
        discarding = true;
      }
    }
    abortRequests();
    pendingRequests.length = 0;
    activeRequests.clear();
    await Promise.allSettled([...requestTasks]);
  } catch (error) {
    if (outputOpen) throw error;
  } finally {
    abortRequests();
    pendingRequests.length = 0;
    activeRequests.clear();
    await Promise.allSettled([...requestTasks, ...parseErrorTasks]);
    settleQueuedOutput();
    if (outputWorker) await outputWorker;
    output.removeListener('error', stopOnOutputFailure);
    output.removeListener('close', stopOnOutputFailure);
    output.removeListener('finish', stopOnOutputFailure);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await runStdio();
