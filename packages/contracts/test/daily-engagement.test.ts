import { expect, it } from 'vitest';
import { dailyPrimaryCoverage } from '../src/index.js';

it('keeps product-specific daily evidence separate from private, deferred and disconnected sources', () => {
  const products =
    'codevetter pace posttrainllm live saas-maker fleet-social chatgpt-memory-insights free-ai high-signal knowledge-base anime-list looptv swe-interview-prep calorie rolepatch karte starboard ai-game app-health motion web-playables what-it-takes-to-win sarthakagrawal-personal anchor meme-lab nutrition-formula-engine daddyrad techdata domain-inbox linkedin-insights'.split(
      ' ',
    );
  const results = products.map(
    (id) => dailyPrimaryCoverage(id, { name: 'anime.completed', count: 1 })?.status,
  );
  expect(results).not.toContain(undefined);
  expect(products.filter((_, i) => results[i] === 'observed')).toEqual(['anime-list']);
  expect(products.filter((_, i) => results[i] === 'deferred')).toEqual(['motion']);
  expect(results.filter((s) => s === 'disconnected')).toHaveLength(15);
  expect(dailyPrimaryCoverage('anime-list', { name: 'anime.status_saved', count: 2 })?.status).toBe(
    'unconfirmed',
  );
  expect(dailyPrimaryCoverage('unknown')).toBeUndefined();
});

it('does not treat missing, unsafe or empty receipts as measured activity', () => {
  expect(dailyPrimaryCoverage('anime-list')?.status).toBe('unconfirmed');
  for (const count of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(dailyPrimaryCoverage('anime-list', { name: 'anime.completed', count })?.status).toBe(
      'unconfirmed',
    );
  }
});

it('retains verified database zeros without accepting totals for private workflows', () => {
  expect(dailyPrimaryCoverage('live', undefined, 0)).toMatchObject({
    total: 0,
    status: 'observed',
  });
  expect(dailyPrimaryCoverage('live', undefined, -1)?.total).toBeUndefined();
  expect(dailyPrimaryCoverage('pace', undefined, 2)?.total).toBeUndefined();
});

it('counts High Signal exposure only with a matching receipt', () => {
  expect(dailyPrimaryCoverage('high-signal', { name: 'pageview', count: 2 })?.status).toBe(
    'unconfirmed',
  );
  expect(
    dailyPrimaryCoverage('high-signal', { name: 'signal.proof_exposed', count: 1 }),
  ).toMatchObject({
    metric: 'Signal pages showing both headline and citation',
    status: 'observed',
  });
});
