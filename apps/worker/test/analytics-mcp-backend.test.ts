import { expect, it, vi } from 'vitest';
import { EndpointQueryResponseV1, type EndpointAggregateV1 } from '@app-health/contracts';
import { D1ControlPlane } from '../src/d1-adapter.js';
import { D1EndpointWriter } from '../src/endpoint-durable.js';
import worker, { type Env } from '../src/index.js';
import { createApiToken } from '../src/workspace-access.js';
import { analysisDatabase } from './analysis-sqlite.js';

it('reads installation and paginated request measurements only for the authorized environment', async () => {
  const { db, sqlite } = analysisDatabase();
  const analytics = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.hostname).toBe('api.cloudflare.com');
    return Response.json({ data: [] });
  });
  try {
    sqlite.exec(`
      INSERT INTO environments(id, app_id, name, created_at) VALUES ('staging', 'app', 'staging', 1);
      INSERT INTO keys (id, app_id, environment_id, verifier_hash, created_at)
      VALUES ('synthetic-key', 'app', 'env', 'synthetic-verifier', 1);
    `);
    const scope = { app_id: 'app', environment_id: 'env' };
    const token = await createApiToken(
      db,
      { id: 'user', label: 'Owner', workspaceId: 'ws', workspaceRole: 'owner' },
      { name: 'Backend reader', permission: 'read', scopes: [scope] },
    );
    const env: Env = {
      DB: db,
      APP_HEALTH_DASHBOARD_HOST: 'dashboard.test',
      APP_HEALTH_INGEST_HOST: 'ingest.test',
      APP_HEALTH_INGEST_ORIGIN: 'https://ingest.test',
      OWNER_AUTH_TOKEN: 'synthetic-backend-mcp-fixture',
      CLOUDFLARE_ACCOUNT_ID: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ANALYTICS_ENGINE_QUERY_TOKEN: 'synthetic',
      TELEMETRY: { writeDataPoint() {} },
      BROWSER_ANALYTICS: { writeDataPoint() {} },
    };
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const http = await worker.fetch(
        new Request('https://dashboard.test/mcp', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token.token}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: { ...scope, ...args } },
          }),
        }),
        env,
      );
      expect(http.status).toBe(200);
      return (await http.json()) as {
        error?: { code: number };
        result: { isError: boolean; content: { text: string }[] };
      };
    };

    const waiting = await call('installation_status');
    expect(waiting.result.isError).toBe(false);
    expect(JSON.parse(waiting.result.content[0].text)).toMatchObject({
      state: 'waiting',
      first_seen: null,
      last_seen: null,
    });
    const now = Date.now();
    const at = now - 120_000;
    analytics.mockResolvedValueOnce(
      Response.json({ data: [{ bot_class: 'verified', pageviews: 4, sample_interval: 2 }] }),
    );
    const quality = await call('traffic_quality', { from: at, to: now });
    expect(quality.result.isError).toBe(false);
    expect(JSON.parse(quality.result.content[0].text)).toMatchObject({
      ...scope,
      from: at,
      to: now,
      time_basis: 'receipt_time',
      qa_internal: 'not_separately_identified',
      bots: {
        status: 'observed',
        pageview_attempts: 4,
        cloudflare_verified: 4,
        recognized_user_agent: 0,
        estimated: true,
        coverage: 'partial',
      },
    });
    const unknownQuality = await call('traffic_quality', { from: at, to: now });
    expect(unknownQuality.result.isError).toBe(false);
    expect(JSON.parse(unknownQuality.result.content[0].text)).toMatchObject({
      bots: { status: 'unknown', reason: 'no_records' },
    });
    expect((await call('traffic_quality', { from: String(at), to: now })).error?.code).toBe(-32602);
    const queryCount = analytics.mock.calls.length;
    const deniedQuality = await call('traffic_quality', {
      from: at,
      to: now,
      environment_id: 'staging',
    });
    expect(deniedQuality.result.isError).toBe(true);
    expect(analytics).toHaveBeenCalledTimes(queryCount);
    const control = new D1ControlPlane(db, 'ws');
    await control.recordIngest('app', 'env', 'worker', at);
    const connected = await call('installation_status');
    expect(JSON.parse(connected.result.content[0].text)).toMatchObject({
      state: 'connected',
      runtime: 'worker',
      first_seen: at,
      last_seen: at,
    });

    const events = [
      { event_id: 'failed', route: '/items/:id', status_code: 503 },
      { event_id: 'passed', route: '/browse', status_code: 200 },
    ].map((event) => ({ ...event, method: 'GET', timestamp: at, duration_ms: 25 }));
    await new D1EndpointWriter(db).accept('app', 'env', 'worker', undefined, events, { now });
    await control.recordFailures('app', 'env', events);
    const direct = await worker.fetch(
      new Request('https://dashboard.test/v1/endpoints?app_id=app&environment_id=env&window=15m', {
        headers: { authorization: `Bearer ${token.token}` },
      }),
      env,
    );
    expect(direct.status).toBe(200);
    const first = await call('request_health', { window: '15m', limit: 1 });
    const second = await call('request_health', { window: '15m', limit: 1, offset: 1 });
    expect(first).toMatchObject({ result: { isError: false } });
    expect(second).toMatchObject({ result: { isError: false } });
    const one = JSON.parse(first.result.content[0].text);
    const two = JSON.parse(second.result.content[0].text);
    expect(one).toMatchObject({ window: '15m', total_endpoints: 2, next_offset: 1 });
    expect(two).toMatchObject({ window: '15m', total_endpoints: 2, next_offset: null });
    const expected = EndpointQueryResponseV1.parse(await direct.json());
    expect([...one.endpoints, ...two.endpoints]).toEqual(expected.endpoints);
    expect(
      [...one.endpoints, ...two.endpoints].map((e: EndpointAggregateV1) => e.route).sort(),
    ).toEqual(['/browse', '/items/:id']);
    expect([...one.endpoints, ...two.endpoints]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ route: '/items/:id', request_count: 1, error_count: 1 }),
        expect.objectContaining({ route: '/browse', request_count: 1, error_count: 0 }),
      ]),
    );
    expect((await call('request_health', { limit: 51 })).error?.code).toBe(-32602);

    const failures = (await call('request_failures', { window: '15m', limit: 1 })).result;
    expect(failures.isError).toBe(false);
    const retained = JSON.parse(failures.content[0].text);
    expect(retained).toMatchObject({
      window: '15m',
      retention_hours: 24,
      limit: 1,
      failures: [
        {
          method: 'GET',
          route: '/items/:id',
          status_code: 503,
          duration_ms: 25,
          occurred_at: at,
          release: null,
        },
      ],
    });
    expect(Object.keys(retained.failures[0]).sort()).toEqual([
      'duration_ms',
      'failure_id',
      'method',
      'occurred_at',
      'release',
      'route',
      'status_code',
    ]);
    expect((await call('request_failures', { limit: 101 })).error?.code).toBe(-32602);
    expect((await call('request_failures', { limit: '1' })).error?.code).toBe(-32602);
    expect((await call('request_failures', { window: '7d' })).error?.code).toBe(-32602);
    for (const name of ['installation_status', 'request_health', 'request_failures']) {
      const denied = (await call(name, { environment_id: 'staging' })).result;
      expect(denied.isError).toBe(true);
      expect(JSON.parse(denied.content[0].text)).toEqual({
        error: 'Credential or workspace role does not permit this route',
      });
    }
    await call('save_definition', { definition: { private: 'do-not-record' } });
    await call('do-not-record');
    const audit = sqlite.prepare("SELECT * FROM workspace_access_audit WHERE channel='mcp'").all();
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'request_failures',
          app_id: 'app',
          environment_id: 'env',
          outcome: 'allowed',
        }),
        expect.objectContaining({ operation: 'request_health', app_id: null, outcome: 'denied' }),
        expect.objectContaining({ operation: 'save_definition', outcome: 'denied' }),
        expect.objectContaining({ operation: 'unrecognized', outcome: 'invalid' }),
      ]),
    );
    expect(JSON.stringify(audit)).not.toContain('do-not-record');
    expect(JSON.stringify(audit)).not.toContain(token.token);
  } finally {
    analytics.mockRestore();
    sqlite.close();
  }
});
