import { expect, it } from 'vitest';
import { handleAnalyticsMcp } from '../src/analytics-mcp.js';

const scope = { app_id: 'app', environment_id: 'prod' };
const reports = {
  service_health: {
    monitoring_report: {},
    alerts: {},
    installation_status: {},
    request_health: { offset: 0, limit: 4 },
    request_failures: { window: '24h' },
  },
  audience_analytics: {
    daily_engagement: {},
    traffic_report: { range: '7d' },
    traffic_quality: { from: 1, to: 2 },
    conversion_report: { filters: { event: 'signup' } },
    list_definitions: {},
  },
};

it.each(['read', 'manage'] as const)(
  'publishes and routes each %s report once',
  async (apiPermission) => {
    const paths: string[] = [];
    const owner = {
      authKind: 'api-token' as const,
      id: 'reader',
      label: 'reader',
      apiPermission,
      apiScopes: [scope],
    };
    async function rpc(method: string, params = {}) {
      const request = new Request('https://health.test/v1/mcp', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const response = await handleAnalyticsMcp(request, owner, async (req, auth) => {
        expect(auth).toBe(owner);
        paths.push(req.method + ' ' + req.url);
        return Response.json({ error: 'denied' }, { status: 403 });
      });
      return response.json() as Promise<{
        result?: { tools: { name: string; inputSchema: { properties: object } }[] };
        error?: { code: number };
      }>;
    }
    const tools = (await rpc('tools/list')).result!.tools;
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        'sites',
        'revenue_report',
        ...Object.keys(reports),
        ...(apiPermission === 'manage' ? ['save_definition', 'delete_definition'] : []),
      ].sort(),
    );
    const send = (name: string, args: unknown) => rpc('tools/call', { name, arguments: args });
    for (const [name, options] of Object.entries(reports)) {
      const tool = tools.find((tool) => tool.name === name)!;
      expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(Object.keys(options).sort());
      for (const [key, extra] of Object.entries(options)) {
        const args = { ...scope, ...extra };
        const legacy = await send(key, args);
        const grouped = await send(name, { [key]: args });
        expect(grouped).toEqual(legacy);
        expect(paths).toHaveLength(2);
        expect(paths[0]).toBe(paths[1]);
        paths.length = 0;
      }
    }
    for (const args of [
      null,
      [],
      {},
      { alerts: scope, request_health: scope },
      { alerts: [] },
      { alerts: {} },
      { constructor: {} },
      { save_definition: scope },
      { daily_engagement: scope },
    ])
      expect((await send('service_health', args)).error?.code).toBe(-32602);
    expect(paths).toEqual([]);
  },
);
