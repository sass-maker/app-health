import { expect, it } from 'vitest';
import {
  createProviderConnection,
  disconnectProvider,
  replaceProviderCredentials,
  verifyConnection,
} from '../src/payment-provider-connections.js';
import { connectionRow, listConnections } from '../src/payment-provider-store.js';
import { providerSession } from '../src/payment-provider-api.js';
import { processProviderResource } from '../src/payment-provider-process.js';
import { providerRevenueReport } from '../src/payment-provider-report.js';
import { providerFixture } from './payment-provider-fixture.js';

const other = { app_id: 'other-app', environment_id: 'other-env' };
it('keeps Dodo payments and refunds separate even with identical event IDs across brands', async () => {
  const a = providerFixture('dodo'),
    b = providerFixture('dodo', 'brand_second');
  try {
    const runtime = { ...b.runtime, db: a.db };
    const first = await a.session();
    const second = await createProviderConnection(runtime, 'ws', { ...b.input, ...other });
    expect(first.connection.account_id).toBe(a.account);
    expect(second.account_id).toBe('dodo.' + second.id);
    expect(await listConnections(a.db, other)).toEqual([second]);
    const c = await connectionRow(a.db, second.id);
    await verifyConnection(runtime, c);
    const session = providerSession(c, b.credentials, b.runtime.fetcher);
    b.payment.total_amount = 3000;
    expect(await processProviderResource(a.db, first, 'payment', 'pay_1')).toMatchObject({
      recorded: 1,
    });
    expect(
      await processProviderResource(a.db, session, 'refund', String(b.refund.refund_id)),
    ).toMatchObject({ recorded: 1 });
    expect(await processProviderResource(a.db, session, 'payment', 'pay_1')).toMatchObject({
      recorded: 0,
    });
    expect(first.requests).toBe(1);
    expect(session.requests).toBe(3);
    const window = {
      from: Math.min(a.time, b.time) - 1,
      to: Date.now(),
      breakdown: 'source' as const,
    };
    const original = await providerRevenueReport(a.db, {
      ...window,
      app_id: 'app',
      environment_id: 'env',
    });
    expect(original.totals).toMatchObject([
      { gross_minor: 1000, refunds_minor: 0, net_minor: 1000, payments: 1 },
    ]);
    const sibling = await providerRevenueReport(a.db, {
      ...window,
      ...other,
      account_id: second.account_id,
    });
    expect(sibling.totals).toMatchObject([
      { gross_minor: 3000, refunds_minor: 200, net_minor: 2800, payments: 1 },
    ]);
    expect(
      (await providerRevenueReport(a.db, { ...window, ...other, account_id: a.account })).totals,
    ).toEqual([]);
    const foreign = providerSession(c, b.credentials, a.runtime.fetcher);
    expect(
      await processProviderResource(a.db, foreign, 'refund', String(a.refund.refund_id)),
    ).toMatchObject({ filtered: 1 });
    await expect(
      replaceProviderCredentials(
        {
          ...runtime,
          fetcher: async () => Response.json({ brand_id: b.selector, business_id: 'unrelated' }),
        },
        c,
        b.credentials,
      ),
    ).rejects.toThrow('replacement_account_mismatch');
    await disconnectProvider(a.runtime, first.connection);
    await replaceProviderCredentials(runtime, c, b.credentials);
    await verifyConnection(runtime, await connectionRow(a.db, c.id));
  } finally {
    a.sqlite.close();
    b.sqlite.close();
  }
});
it('reserves each brand once in its business workspace and mode, including after disconnect', async () => {
  const a = providerFixture('dodo'),
    b = providerFixture('dodo', 'brand_second');
  try {
    const owner = await a.connect();
    const runtime = { ...b.runtime, db: a.db };
    const add = () => createProviderConnection(runtime, 'ws', b.input);
    await expect(createProviderConnection(runtime, 'other-workspace', b.input)).rejects.toThrow(
      'reserved',
    );
    await expect(a.connect()).rejects.toThrow('reserved');
    const results = await Promise.allSettled([add(), add()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const link = a.sqlite.prepare('SELECT connection_id FROM dodo_brand_connections').get()!;
    const child = await connectionRow(a.db, String(link.connection_id));
    await disconnectProvider(runtime, child);
    await disconnectProvider(a.runtime, owner);
    await expect(add()).rejects.toThrow('reserved');
    await expect(a.connect()).rejects.toThrow('reserved');
    expect(a.sqlite.prepare('SELECT count(*) n FROM payment_connections').get()).toEqual({ n: 2 });
    expect(() => a.sqlite.exec("UPDATE dodo_brand_connections SET brand_id='new'")).toThrow(
      'immutable',
    );
    expect(() => a.sqlite.exec('DELETE FROM dodo_brand_connections')).toThrow('reserved');
    expect(
      (await createProviderConnection(runtime, 'ws', { ...b.input, mode: 'live' })).account_id,
    ).toBe(a.account);
  } finally {
    a.sqlite.close();
    b.sqlite.close();
  }
});

it('keeps one business owner when two initial brands connect concurrently', async () => {
  const a = providerFixture('dodo');
  const b = providerFixture('dodo', 'brand_second');
  try {
    const connect = (brand: typeof a) =>
      createProviderConnection({ ...brand.runtime, db: a.db }, 'ws', brand.input);
    const brands = [a, b];
    const results = await Promise.allSettled(brands.map(connect));
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
    // One client may have raced the initial reservation. An explicit retry
    // must use the new owner without replacing either brand's credentials.
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        expect(result.reason).toMatchObject({
          status: 409,
          code: 'provider_account_reserved_or_connection_unavailable',
        });
        await connect(brands[index]!);
      }
    }
    const rows = await listConnections(a.db, a.input);
    expect(rows).toHaveLength(2);
    expect(rows.map((c) => c.selector).sort()).toEqual(['brand_second', 'brand_test']);
    expect(rows.filter((c) => c.account_id === a.account)).toHaveLength(1);
    for (const row of rows) {
      expect(row).not.toHaveProperty('dodo_business_id');
      const internal = await connectionRow(a.db, row.id);
      expect(internal.dodo_business_id ?? internal.account_id).toBe(a.account);
    }
  } finally {
    a.sqlite.close();
    b.sqlite.close();
  }
});
