import {
  DEFAULT_FAILURE_QUERY_LIMIT,
  EndpointQueryResponseV1,
  FAILURE_RETENTION_HOURS,
  FailureQueryRequestV1,
  MAX_FAILURE_QUERY_LIMIT,
  SpeedReportQuery,
  WINDOWS,
} from '@app-health/contracts';
import type { OwnerIdentity } from './identity.js';
import { readPublicJson } from './public-body.js';

type Dispatch = (request: Request, owner: OwnerIdentity) => Promise<Response>;
const versions = ['2025-03-26', '2025-06-18', '2025-11-25'];
const scopeProperties = { app_id: { type: 'string' }, environment_id: { type: 'string' } };
const DEFAULT_ENDPOINT_LIMIT = 25;
const MAX_ENDPOINT_LIMIT = 50;
const tools: {
  name: string;
  description: string;
  path: string;
  properties: Record<string, unknown>;
  required: string[];
  write?: boolean;
}[] = [
  {
    name: 'monitoring_report',
    description:
      'Declared monitoring coverage, latest synthetic check results and freshness for one authorized production project. Missing, stale and private coverage is explicit; a public check does not prove private or native workflows.',
    path: '/v1/workspace/monitoring',
    properties: scopeProperties,
    required: ['app_id', 'environment_id'],
  },
  {
    name: 'alerts',
    description:
      'Recent production failures, degradation, recovery and response receipts for one authorized production project. Returns event metadata only. Use monitoring_report for check coverage; this scoped feed omits workspace probe heartbeats.',
    path: '/v1/workspace/alerts',
    properties: scopeProperties,
    required: ['app_id', 'environment_id'],
  },
  {
    name: 'sites',
    description: 'List projects and environments authorized by this token.',
    path: '/v1/apps',
    properties: {},
    required: [],
  },
  {
    name: 'installation_status',
    description:
      'Read the backend installation state and first and last accepted request receipts for an authorized project environment.',
    path: '/v1/installation/status',
    properties: scopeProperties,
    required: ['app_id', 'environment_id'],
  },
  {
    name: 'request_health',
    description:
      'Read paginated backend request counts, error rates and latency by normalized route for an authorized environment. For successes_at_edge routes, report captured 5xx counts; Cloudflare HTTP analytics provides the overall rate. Follow next_offset for more routes.',
    path: '/v1/endpoints',
    properties: {
      ...scopeProperties,
      window: { enum: WINDOWS },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_ENDPOINT_LIMIT,
        default: DEFAULT_ENDPOINT_LIMIT,
      },
      offset: { type: 'integer', minimum: 0, default: 0 },
    },
    required: ['app_id', 'environment_id'],
  },
  {
    name: 'request_failures',
    description: `Read retained 4xx and 5xx request samples for one authorized environment. Includes normalized routes, status, latency, timestamps and releases, with up to ${FAILURE_RETENTION_HOURS} hours of retention. Use request_health for aggregate rates.`,
    path: '/v1/failures',
    properties: {
      ...scopeProperties,
      window: { enum: WINDOWS, default: '24h' },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_FAILURE_QUERY_LIMIT,
        default: DEFAULT_FAILURE_QUERY_LIMIT,
      },
    },
    required: ['app_id', 'environment_id'],
  },
  {
    name: 'daily_engagement',
    description:
      'Read daily browser, API, native and named engagement measurements for one authorized project environment. primary_action is a positive unsampled receipt, distinct from CTA intent. action_browsers counts distinct browsers performing it and the subset acting on a return visit, possibly the same day. Missing counts are unknown. primary_coverage.total is a verified database count including zero. UTC totals only use the named UTC date. Unconfirmed or disconnected counts are unknown. Dates use Asia/Kolkata; defaults to the last completed day. Set speed_class to include daily Web Vitals and server timings for the same environment.',
    path: '/v1/reports/daily-engagement?capture_applicability=1&browser_visitor_unknown_reason=1&feedback_applicability=1&primary_action=1&primary_coverage=1&action_browsers=1',
    properties: {
      ...scopeProperties,
      date: { type: 'string', format: 'date' },
      speed_class: { enum: SpeedReportQuery.shape.class.removeDefault().options },
    },
    required: ['app_id', 'environment_id'],
  },
  {
    name: 'traffic_report',
    description:
      'Pageviews, visitors, sources, named events and event breakdowns. Sampling is disclosed.',
    path: '/v1/analytics/report',
    properties: {
      ...scopeProperties,
      range: { enum: ['1h', '24h', '7d', '30d'] },
      event: { type: 'string' },
      breakdown: { enum: ['audience', 'acquisition', 'technology'] },
    },
    required: ['app_id', 'environment_id'],
  },
  {
    name: 'traffic_quality',
    description:
      'Read recognized bot pageview attempts for one authorized project environment over a past interval of up to 30 days within the last 90 days. Pass from and to as Unix timestamps in milliseconds. Sampling, partial coverage and unknown data remain explicit.',
    path: '/v1/analytics/traffic-quality',
    properties: { ...scopeProperties, from: { type: 'integer' }, to: { type: 'integer' } },
    required: ['app_id', 'environment_id', 'from', 'to'],
  },
  {
    name: 'conversion_report',
    description:
      'Observed archived goals, ordered funnels, event properties and values. Source completeness is disclosed.',
    path: '/v1/analytics/conversions',
    properties: {
      ...scopeProperties,
      range: { enum: ['1h', '24h', '7d', '30d'] },
      event: { type: 'string' },
      filters: { type: 'object' },
    },
    required: ['app_id', 'environment_id'],
  },
  {
    name: 'revenue_report',
    description:
      'Custom recorded cashflows by default. Select basis=provider or a payment provider for provider-created-date revenue. Currencies and provider namespaces stay separate; read coverage_note.',
    path: '/v1/analytics/revenue',
    properties: {
      ...scopeProperties,
      basis: { enum: ['custom', 'provider'] },
      from: { type: 'integer' },
      to: { type: 'integer' },
      breakdown: { enum: ['source', 'page', 'country', 'campaign'] },
      mode: { enum: ['live', 'test'] },
      currency: { type: 'string' },
      provider: { enum: ['custom', 'stripe', 'polar', 'dodo'] },
      account_id: { type: 'string' },
    },
    required: ['app_id', 'environment_id', 'from', 'to'],
  },
  {
    name: 'list_definitions',
    description: 'List saved goals, funnels and segments.',
    path: '/v1/analytics/definitions',
    properties: scopeProperties,
    required: ['app_id', 'environment_id'],
  },
  {
    name: 'save_definition',
    description: 'Create or update one goal, funnel or saved segment. Requires manage permission.',
    path: '/v1/analytics/definitions',
    properties: { ...scopeProperties, id: { type: 'string' }, definition: { type: 'object' } },
    required: ['app_id', 'environment_id', 'definition'],
    write: true,
  },
  {
    name: 'delete_definition',
    description: 'Delete one goal, funnel or saved segment. Requires manage permission.',
    path: '/v1/analytics/definitions',
    properties: { ...scopeProperties, id: { type: 'string' } },
    required: ['app_id', 'environment_id', 'id'],
    write: true,
  },
];
const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const rpcError = (id: unknown, code: number, message: string) =>
  json(200, { jsonrpc: '2.0', id: id ?? null, error: { code, message } });

// Discovery and dispatch share the same closed read groups. Keep money,
// site enumeration and both manage-only operations separate.
const reports = [
  {
    name: 'service_health',
    description: 'Check monitoring, alerts, installation, endpoint health or request failures.',
    options: [
      'monitoring_report',
      'alerts',
      'installation_status',
      'request_health',
      'request_failures',
    ],
  },
  {
    name: 'audience_analytics',
    description: 'Read traffic, bot coverage, engagement, conversions or saved definitions.',
    options: [
      'traffic_report',
      'traffic_quality',
      'daily_engagement',
      'conversion_report',
      'list_definitions',
    ],
  },
];

function describeTool(tool: (typeof tools)[number]) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: {
      type: 'object',
      properties: tool.properties,
      required: tool.required,
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: !tool.write,
      destructiveHint: tool.name === 'delete_definition',
    },
  };
}

function catalog(owner: OwnerIdentity) {
  const available = tools.filter((tool) => !tool.write || owner.apiPermission === 'manage');
  const standalone = available.filter(
    (tool) => !reports.some((group) => group.options.includes(tool.name)),
  );
  return [
    ...standalone.map(describeTool),
    ...reports.map((group) => ({
      name: group.name,
      description: group.description + ' Supply exactly one named option containing its arguments.',
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          available
            .filter((tool) => !tool.write && group.options.includes(tool.name))
            .map((tool) => [
              tool.name,
              { ...describeTool(tool).inputSchema, description: tool.description },
            ]),
        ),
        additionalProperties: false,
        minProperties: 1,
        maxProperties: 1,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    })),
  ];
}

function resolveCall(params: unknown) {
  if (!params || typeof params !== 'object') throw new Error('Invalid tool parameters');
  const { name, arguments: args = {} } = params as { name?: unknown; arguments?: unknown };
  const group = reports.find((report) => report.name === name);
  if (!group) return { name, args };
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid option');
  const keys = Object.keys(args);
  const option = keys[0];
  if (keys.length !== 1 || !option || !group.options.includes(option))
    throw new Error('Select one report');
  return { name: option, args: (args as Record<string, unknown>)[option] };
}

export function integrationSkill(owner: OwnerIdentity, origin: string) {
  return `---\nname: app-health-instance\ndescription: Query this App Health instance and manage authorized conversion definitions.\n---\n\n# App Health\n\nUse the stateless Streamable HTTP MCP endpoint at ${origin}/v1/mcp.\nAuthenticate with Authorization: Bearer and an App Health workspace API token.\nKeep the token in your client's secret configuration. Never place it in browser storage, source control, prompts, URLs, or report output.\n\nThe token is restricted to these project/environment pairs:\n${(owner.apiScopes ?? []).map((scope) => `- ${scope.app_id} / ${scope.environment_id}`).join('\n')}\n\nAvailable reports include traffic and named events, archived goals/funnels/properties, and recorded revenue. Read sampling and source-coverage fields before interpreting counts. Revenue currencies remain separate. No provider completeness is inferred. For revenue_report, the default is custom recorded cashflows; pass basis=provider (or provider=stripe|polar|dodo) for connected-provider revenue and read coverage_note.\n\n${owner.apiPermission === 'manage' ? 'This token can also create, update and delete goals, funnels and saved segments.' : 'This token is read-only.'}\nIt cannot create API tokens, manage members or invitations, rotate ingest keys, or publish analytics shares.\n\nCall sites first. Use service_health for backend checks, audience_analytics for engagement and conversions, and revenue_report for cashflows. For grouped tools pass one named option with app_id and environment_id inside it, for example service_health({alerts: {app_id, environment_id}}). Use installation_status to confirm the first and latest accepted backend request. Use request_health to inspect aggregated route measurements and follow next_offset to page. Use request_failures to inspect retained 4xx and 5xx samples for that environment. Use traffic_quality for recognized bot attempts and their sampling or coverage status. Use daily_engagement for the last completed Asia/Kolkata day or specify a date in YYYY-MM-DD format; pass speed_class to include the scoped daily speed report. Use short periods when archive limits are reached. For conversion definitions, list_definitions precedes any mutation; reuse an existing definition id when updating.\n`;
}

function revenuePath(input: Record<string, unknown>) {
  const provider = input.provider;
  const basis = input.basis ?? (provider && provider !== 'custom' ? 'provider' : 'custom');
  if (
    (basis !== 'custom' && basis !== 'provider') ||
    (basis === 'provider' && provider === 'custom') ||
    (basis === 'custom' && provider !== undefined && provider !== 'custom')
  )
    throw new Error('Invalid revenue basis');
  return basis === 'provider' ? '/v1/analytics/provider-revenue' : '/v1/analytics/revenue';
}

function endpointPage(limit: unknown = DEFAULT_ENDPOINT_LIMIT, offset: unknown = 0) {
  if (
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_ENDPOINT_LIMIT ||
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw new Error('Invalid endpoint pagination');
  return { limit, offset };
}

function endpointReport(body: unknown, { limit, offset }: ReturnType<typeof endpointPage>) {
  const { endpoints, ...summary } = EndpointQueryResponseV1.parse(body);
  const items = endpoints.slice(offset, offset + limit);
  const end = offset + items.length;
  return {
    ...summary,
    endpoints: items,
    total_endpoints: endpoints.length,
    next_offset: end < endpoints.length ? end : null,
  };
}

type Observe = (operation: string, status: number) => void;
async function callTool(
  params: unknown,
  owner: OwnerIdentity,
  origin: string,
  dispatch: Dispatch,
  observe?: Observe,
) {
  observe?.('unrecognized', 400);
  const { name, args } = resolveCall(params);
  const tool = tools.find((entry) => entry.name === name);
  if (tool) observe?.(tool.name, tool.write && owner.apiPermission !== 'manage' ? 403 : 400);
  if (
    !tool ||
    (tool.write && owner.apiPermission !== 'manage') ||
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args)
  )
    throw new Error('Tool unavailable');
  const input = args as Record<string, unknown>;
  if (
    Object.keys(input).some((key) => !Object.hasOwn(tool.properties, key)) ||
    tool.required.some((key) => input[key] === undefined)
  )
    throw new Error('Invalid tool arguments');
  if (name === 'request_failures') FailureQueryRequestV1.parse(input);
  if (name === 'traffic_quality' && ![input.from, input.to].every(Number.isSafeInteger))
    throw new Error('Traffic quality bounds must be integer timestamps');
  const page = name === 'request_health' ? endpointPage(input.limit, input.offset) : null;
  const target = new URL(name === 'revenue_report' ? revenuePath(input) : tool.path, origin);
  if (name === 'daily_engagement' && input.speed_class !== undefined) {
    SpeedReportQuery.shape.class.parse(input.speed_class);
    target.searchParams.set('speed', '1');
  }
  if (tool.write && input.id !== undefined) {
    if (typeof input.id !== 'string' || !/^[a-f0-9-]{36}$/.test(input.id))
      throw new Error('Invalid definition id');
    target.pathname += `/${input.id}`;
  }
  for (const [key, value] of Object.entries(input)) {
    if (['definition', 'id', 'basis'].includes(key)) continue;
    if (page && (key === 'limit' || key === 'offset')) continue;
    if (key === 'filters') target.searchParams.set(key, JSON.stringify(value));
    else if (typeof value === 'string' || typeof value === 'number')
      target.searchParams.set(key, String(value));
    else throw new Error('Invalid tool argument value');
  }
  const method =
    name === 'delete_definition' ? 'DELETE' : tool.write ? (input.id ? 'PUT' : 'POST') : 'GET';
  const response = await dispatch(
    new Request(target, {
      method,
      ...(name === 'save_definition'
        ? {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(input.definition),
          }
        : {}),
    }),
    owner,
  );
  const body = await response.json();
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(page && response.ok ? endpointReport(body, page) : body),
      },
    ],
    isError: !response.ok,
  };
}

export async function handleAnalyticsMcp(
  request: Request,
  owner: OwnerIdentity,
  dispatch: Dispatch,
  observe?: Observe,
) {
  const origin = new URL(request.url).origin;
  if (request.headers.has('origin') && request.headers.get('origin') !== origin)
    return json(403, { error: 'Origin forbidden' });
  if (owner.authKind !== 'api-token') return json(401, { error: 'Workspace API token required' });
  if (request.method !== 'POST')
    return new Response(null, {
      status: 405,
      headers: { allow: 'POST', 'cache-control': 'no-store' },
    });
  const protocol = request.headers.get('mcp-protocol-version');
  if (protocol && !versions.includes(protocol))
    return json(400, { error: 'Unsupported MCP protocol version' });
  const accept = request.headers.get('accept') ?? '';
  if (!accept.includes('application/json') || !accept.includes('text/event-stream'))
    return json(406, { error: 'Accept application/json and text/event-stream' });
  if (!request.headers.get('content-type')?.startsWith('application/json'))
    return json(415, { error: 'Use application/json' });
  let message: { jsonrpc?: unknown; method?: unknown; id?: unknown; params?: unknown };
  try {
    const parsed = await readPublicJson(request, 32768);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return rpcError(null, -32600, 'Invalid request');
    message = parsed;
  } catch {
    return rpcError(null, -32700, 'Invalid JSON');
  }
  if (
    message.jsonrpc !== '2.0' ||
    typeof message.method !== 'string' ||
    (Object.hasOwn(message, 'id') &&
      typeof message.id !== 'string' &&
      typeof message.id !== 'number')
  )
    return rpcError(null, -32600, 'Invalid request');
  if (!Object.hasOwn(message, 'id'))
    return message.method.startsWith('notifications/')
      ? new Response(null, { status: 202 })
      : json(400, { error: 'Request id required' });
  let result: unknown;
  if (message.method === 'initialize') {
    const requested = (message.params as { protocolVersion?: string } | undefined)?.protocolVersion;
    result = {
      protocolVersion: requested && versions.includes(requested) ? requested : versions.at(-1),
      capabilities: { tools: {} },
      serverInfo: { name: 'App Health', version: '1.0.0' },
    };
  } else if (message.method === 'ping') result = {};
  else if (message.method === 'tools/list') result = { tools: catalog(owner) };
  else if (message.method === 'tools/call') {
    try {
      result = await callTool(message.params, owner, origin, dispatch, observe);
    } catch {
      return rpcError(message.id, -32602, 'Invalid or unauthorized tool arguments');
    }
  } else return rpcError(message.id, -32601, 'Method not found');
  return json(200, { jsonrpc: '2.0', id: message.id, result });
}
