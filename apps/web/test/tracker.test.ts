import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { BrowserBatchV1 } from '@app-health/contracts';
import type { AppHealthTracker } from '../public/tracker.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const api = (): AppHealthTracker => window.appHealth!;
const source = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../public/tracker.js'),
  'utf8',
);
let originalPush: History['pushState'];
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  globalThis.localStorage?.clear();
  globalThis.sessionStorage?.clear();
  originalPush = history.pushState;
  const script = document.createElement('script');
  script.dataset.key = 'ahk_pub_test';
  script.dataset.endpoint = '/v1/browser';
  vi.spyOn(document, 'currentScript', 'get').mockReturnValue(script);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 202 }));
  await import('../public/tracker.js');
});
afterEach(() => {
  api()?.stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it('ships under 4.72KB gzip and sends sanitized pageviews and explicit events without credentials', async () => {
  // The bundled transactional identity authority adds no extra script request or CSP permission.
  expect(gzipSync(source).length).toBeLessThanOrEqual(4720);
  api().page('/users/123?email=private@example.com#token');
  api().track('signup.completed');
  await api().flush();
  const call = vi.mocked(fetch).mock.calls[0][1]!;
  expect(call.credentials).toBe('omit');
  const body = JSON.parse(String(call.body));
  expect(BrowserBatchV1.safeParse(body).success).toBe(true);
  expect(body.events).toHaveLength(3);
  expect(body.events[1].path).toBe('/users/:id');
  expect(body.events[2].name).toBe('signup.completed');
  expect(String(call.body)).not.toContain('private@example.com');
  expect(api().diagnostics().accepted).toBe(3);
});
it('retries the same batch ID, bounds retry attempts and reports dropped events', async () => {
  vi.mocked(fetch).mockResolvedValue({ ok: false, status: 503 } as Response);
  await api().flush();
  await api().flush();
  await api().flush();
  for (const [, init] of vi.mocked(fetch).mock.calls)
    expect(BrowserBatchV1.safeParse(JSON.parse(String(init?.body))).success).toBe(true);
  const ids = vi
    .mocked(fetch)
    .mock.calls.map(([, init]) => JSON.parse(String(init?.body)).batch_id);
  expect(new Set(ids).size).toBe(1);
  expect(api().diagnostics()).toMatchObject({ retries: 3, dropped: 1, queued: 0 });
});
it('packs rich unicode events by UTF-8 bytes and retains stable retry payloads', async () => {
  const properties = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [`field_${index}`, '🌍'.repeat(100)]),
  );
  for (let index = 0; index < 12; index++) api().track('purchase', properties, index);
  vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 503 } as Response);
  await api().flush();
  await api().flush();
  while (api().diagnostics().queued) await api().flush();
  const bodies = vi.mocked(fetch).mock.calls.map(([, init]) => String(init?.body));
  expect(bodies[0]).toBe(bodies[1]);
  for (const body of bodies) {
    expect(new Blob([body]).size).toBeLessThanOrEqual(32768);
    expect(BrowserBatchV1.safeParse(JSON.parse(body)).success).toBe(true);
  }
  expect(api().diagnostics()).toMatchObject({ accepted: 13, dropped: 0, queued: 0 });
});
it('tracks SPA navigation once and restores hooks and timers on stop', async () => {
  history.pushState({}, '', '/pricing');
  history.replaceState({}, '', '/pricing?utm_source=test');
  api().track('invalid event name');
  await api().flush();
  expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)).events).toHaveLength(2);
  expect(api().diagnostics().dropped).toBe(1);
  api().stop();
  expect(history.pushState).toBe(originalPush);
  await vi.advanceTimersByTimeAsync(30000);
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('keeps a beacon batch for retry until an acknowledged response and sends no hidden heartbeats', async () => {
  const beacon = vi.fn().mockReturnValue(true);
  vi.stubGlobal('navigator', { sendBeacon: beacon });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  window.dispatchEvent(new Event('pagehide'));
  await vi.waitFor(() => expect(beacon).toHaveBeenCalledOnce());
  expect(api().diagnostics().accepted).toBe(0);
  await vi.advanceTimersByTimeAsync(16000);
  expect(fetch).not.toHaveBeenCalled();
});

it('bounds queued events and never retries permanent collector rejection', async () => {
  for (let index = 0; index < 105; index++) api().track('checkout');
  expect(api().diagnostics()).toMatchObject({ queued: 100, dropped: 6 });
  vi.mocked(fetch).mockResolvedValue({ ok: false, status: 403 } as Response);
  await api().flush();
  expect(api().diagnostics()).toMatchObject({ queued: 75, dropped: 31, retries: 0 });
});
it('survives disabled storage and malformed or oversized paths, and stores only referrer host', async () => {
  api().stop();
  vi.resetModules();
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('disabled');
  });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('disabled');
  });
  vi.spyOn(document, 'referrer', 'get').mockReturnValue('https://search.example/path?q=private');
  await import('../public/tracker.js');
  api().page('/%ZZ');
  api().page('/' + 'abcd/'.repeat(100));
  api().page('/alice%40example.com');
  await api().flush();
  // Losing storage can start a fallback session. Each session retains its own batch.
  await api().flush();
  const batches = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  for (const batch of batches) {
    expect(BrowserBatchV1.safeParse(batch).success).toBe(true);
    expect(batch.session_id).toMatch(/^[a-f0-9-]{36}$/);
  }
  const events = batches.flatMap((batch) => batch.events);
  expect(events.slice(1).map((event: { path: string }) => event.path)).toEqual([
    '/',
    '/:path',
    '/:id',
  ]);
  expect(events[1].referrer).toBe('search.example');
});

it('supports strict session identity without persistent visitor fields', async () => {
  api().stop();
  vi.resetModules();
  const script = document.createElement('script');
  script.dataset.key = 'ahk_pub_test';
  script.dataset.identity = 'session';
  script.dataset.endpoint = '/v1/browser';
  vi.spyOn(document, 'currentScript', 'get').mockReturnValue(script);
  await import('../public/tracker.js');
  vi.mocked(fetch).mockClear();
  await window.appHealth!.flush();
  const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
  expect(BrowserBatchV1.safeParse(body).success).toBe(true);
  expect(body).not.toHaveProperty('visitor_id');
  expect(body).not.toHaveProperty('visit_type');
});

it('shares an anonymous visitor across reloads, rotates visits after inactivity, and persists attribution', async () => {
  api().stop();
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  history.replaceState({}, '', '/landing?utm_source=launch&utm_medium=email&utm_campaign=summer');
  vi.resetModules();
  const script = document.createElement('script');
  script.dataset.key = 'ahk_pub_test';
  script.dataset.endpoint = '/v1/browser';
  vi.spyOn(document, 'currentScript', 'get').mockReturnValue(script);
  await import('../public/tracker.js');
  vi.mocked(fetch).mockClear();
  await api().flush();
  await api().flush();
  const first = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
  expect(first.visit_type).toBe('new');
  expect(first.attribution).toMatchObject({
    source: 'launch',
    medium: 'email',
    campaign: 'summer',
    entry_path: '/landing',
  });
  api().stop();
  vi.resetModules();
  const nextScript = document.createElement('script');
  nextScript.dataset.key = 'ahk_pub_test';
  nextScript.dataset.endpoint = '/v1/browser';
  vi.spyOn(document, 'currentScript', 'get').mockReturnValue(nextScript);
  await import('../public/tracker.js');
  await api().flush();
  vi.setSystemTime(Date.now() + 1_800_001);
  api().page('/returning');
  await api().flush();
  await api().flush();
  const second = JSON.parse(String(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.body));
  expect(second.visitor_id).toBe(first.visitor_id);
  expect(second.session_id).not.toBe(first.session_id);
  expect(second.visit_type).toBe('returning');
  expect(second.attribution).toMatchObject({
    source: '',
    medium: '',
    campaign: '',
    entry_path: '/returning',
  });
});

it('sanitizes UTM values and omits persistent identity when storage is unavailable', async () => {
  api().stop();
  history.replaceState({}, '', '/landing?utm_source=alice%40example.com&utm_campaign=launch%21');
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('disabled');
  });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('disabled');
  });
  vi.resetModules();
  const script = document.createElement('script');
  script.dataset.key = 'ahk_pub_test';
  script.dataset.endpoint = '/v1/browser';
  vi.spyOn(document, 'currentScript', 'get').mockReturnValue(script);
  await import('../public/tracker.js');
  vi.mocked(fetch).mockClear();
  api().page('/landing?utm_source=alice%40example.com&utm_campaign=launch%21');
  await api().flush();
  const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
  expect(body).not.toHaveProperty('visitor_id');
  expect(body.attribution).toMatchObject({ source: 'aliceexample.com', campaign: 'launch' });
});
it('uses at most two idle heartbeats per visible minute and cancels redundant scheduled flushes', async () => {
  await api().flush();
  vi.mocked(fetch).mockClear();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(30_000);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  for (const [, init] of vi.mocked(fetch).mock.calls)
    expect(JSON.parse(String(init?.body)).events).toEqual([]);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('does not install duplicate trackers or initialize without a public key', async () => {
  const first = api();
  vi.resetModules();
  await import('../public/tracker.js');
  expect(api()).toBe(first);
  first.stop();
  vi.spyOn(document, 'currentScript', 'get').mockReturnValue(null);
  vi.resetModules();
  await import('../public/tracker.js');
  expect(api()).toBeUndefined();
});
it('aborts outstanding delivery on stop and drops unsupported referrer host syntax', async () => {
  vi.spyOn(document, 'referrer', 'get').mockReturnValue('http://[::1]/private');
  api().page('/pricing');
  let signal: AbortSignal | undefined;
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    signal = init?.signal as AbortSignal;
    return await new Promise<Response>((_resolve, reject) =>
      signal!.addEventListener('abort', () => reject(new Error('aborted'))),
    );
  });
  const tracker = api();
  const delivery = tracker.flush();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
  expect(body.events[1].referrer).toBe('');
  tracker.stop();
  expect(signal?.aborted).toBe(true);
  await delivery;
  await vi.advanceTimersByTimeAsync(60000);
  expect(fetch).toHaveBeenCalledOnce();
});

it('does not count internal navigation as an external traffic source', async () => {
  vi.spyOn(document, 'referrer', 'get').mockReturnValue(`${location.origin}/pricing`);
  api().page('/docs');
  await api().flush();
  const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
  expect(body.events[1].referrer).toBe('');
});

it('accepts bounded explicit properties and values, snapshots caller objects, and drops invalid data', async () => {
  const properties = { plan: 'pro', seats: 2, trial: false };
  api().track('plan.selected', properties, 29.5);
  properties.plan = 'changed';
  for (const [data, value] of [
    [{ nested: {} }, undefined],
    [{ too_long: 'x'.repeat(201) }, undefined],
    [{ bad: null }, undefined],
    [{ valid: Infinity }, undefined],
    [{ 'bad-key': true }, undefined],
    [{ constructor: 'private' }, undefined],
    [
      Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`key_${index}`, true])),
      undefined,
    ],
    [undefined, Infinity],
    [undefined, 1e12 + 1],
  ])
    api().track('invalid', data as Record<string, string>, value as number);
  await api().flush();
  const batch = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
  expect(BrowserBatchV1.safeParse(batch).success).toBe(true);
  expect(batch.events).toHaveLength(2);
  expect(batch.events[1]).toMatchObject({
    name: 'plan.selected',
    properties: { plan: 'pro', seats: 2, trial: false },
    value: 29.5,
  });
  expect(api().diagnostics().dropped).toBe(9);
});

it('tracks hash routes only when enabled and redacts route identifiers and secrets', async () => {
  api().stop();
  window.localStorage?.clear();
  history.replaceState({}, '', '/shell#/orders/123?token=private#secret');
  vi.resetModules();
  const script = document.createElement('script');
  script.dataset.key = 'ahk_pub_test';
  script.dataset.hash = 'true';
  vi.spyOn(document, 'currentScript', 'get').mockReturnValue(script);
  await import('../public/tracker.js');
  api().track('checkout');
  history.pushState({}, '', '/shell#/pricing?private=true');
  window.dispatchEvent(new Event('hashchange'));
  await api().flush();
  const batch = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
  expect(batch.events.map((event: { path: string }) => event.path)).toEqual([
    '/orders/:id',
    '/orders/:id',
    '/pricing',
  ]);
  expect(batch.attribution.entry_path).toBe('/orders/:id');
  expect(JSON.stringify(batch)).not.toContain('private');
  expect(JSON.stringify(batch)).not.toContain('secret');
  api().stop();
  window.dispatchEvent(new Event('hashchange'));
  expect(window.appHealth).toBeUndefined();
});

it('uses spare capacity without scheduling a send or turning heartbeats into writes', async () => {
  const tracker = api();
  await tracker.flush();
  vi.mocked(fetch).mockClear();
  expect(tracker.trackOnNextBatch('bad name')).toBe(false);
  expect(tracker.trackOnNextBatch('game_progressed')).toBe(true);
  expect(tracker.trackOnNextBatch('duplicate')).toBe(false);
  await vi.advanceTimersByTimeAsync(2000);
  expect(fetch).not.toHaveBeenCalled();
  await tracker.flush();
  tracker.track('regular');
  await tracker.flush();
  const batches = vi
    .mocked(fetch)
    .mock.calls.map(([, init]) => BrowserBatchV1.parse(JSON.parse(String(init?.body))));
  expect(batches.map((batch) => batch.events.map((event) => event.name))).toEqual([
    [],
    ['regular', 'game_progressed'],
  ]);
});
it('does not split full batches or displace their original actions', async () => {
  await vi.waitFor(() => expect(api().trackOnNextBatch('optional')).toBe(true));
  for (let i = 0; i < 24; i++) api().track('regular');
  await api().flush();
  expect(fetch).toHaveBeenCalledTimes(1);
  const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
  expect(body.events).toHaveLength(25);
  expect(body.events.at(-1).name).toBe('regular');
  expect(api().diagnostics().queued).toBe(0);
});
it('clears staged actions when excluded', async () => {
  await vi.waitFor(() => expect(api().trackOnNextBatch('optional')).toBe(true));
  api().ignore(true);
  expect(api().trackOnNextBatch('ignored')).toBe(false);
  api().ignore(false);
  await api().flush();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)).events).toHaveLength(1);
});

it('keeps optional actions stable on retries and drops them across sessions', async () => {
  await api().flush();
  const send = vi.mocked(fetch);
  send.mockClear().mockResolvedValueOnce({ ok: false, status: 503 } as Response);
  expect(api().trackOnNextBatch('completed')).toBe(true);
  api().track('normal');
  await api().flush();
  await api().flush();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0][1]?.body).toBe(send.mock.calls[1][1]?.body);
  expect(String(send.mock.calls[0][1]?.body)).toContain('completed');
  expect(api().trackOnNextBatch('old_session')).toBe(true);
  vi.setSystemTime(Date.now() + 1800001);
  api().page();
  await api().flush();
  expect(send).toHaveBeenCalledTimes(3);
  expect(String(send.mock.calls[2][1]?.body)).not.toContain('old_session');
});
it('does not submit a standalone beacon or duplicate a navigation handoff', async () => {
  await api().flush();
  const beacon = vi.fn().mockReturnValue(true);
  vi.stubGlobal('navigator', { sendBeacon: beacon });
  expect(api().trackOnNextBatch('completed')).toBe(true);
  await api().flushForNavigation!();
  expect(beacon).not.toHaveBeenCalled();
  api().track('normal');
  await api().flushForNavigation!();
  await api().flushForNavigation!();
  expect(beacon).toHaveBeenCalledTimes(1);
});
it('drops the optional action when the original UTF-8 payload nearly fills the byte limit', async () => {
  await api().flush();
  const send = vi.mocked(fetch);
  const pack = (tail: string) => {
    const props = Object.fromEntries(
      Array.from({ length: 19 }, (_, i) => ['item_' + i, '🌍'.repeat(100)]),
    );
    for (let i = 0; i < 4; i++) api().track('normal', { ...props, tail });
  };
  pack('');
  await api().flush();
  const remaining = 32768 - Buffer.byteLength(String(send.mock.calls[1][1]?.body));
  expect(remaining).toBeGreaterThan(0);
  const tail = '🌍'.repeat(Math.floor(remaining / 16));
  expect(tail.length).toBeLessThanOrEqual(200);
  expect(api().trackOnNextBatch('optional')).toBe(true);
  pack(tail);
  await api().flush();
  expect(send).toHaveBeenCalledTimes(3);
  const body = String(send.mock.calls[2][1]?.body);
  expect(Buffer.byteLength(body)).toBeGreaterThan(32750);
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(32768);
  expect(BrowserBatchV1.parse(JSON.parse(body)).events).toHaveLength(4);
  expect(api().diagnostics().queued).toBe(0);
});
