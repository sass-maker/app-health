import { expect, it } from 'vitest';
import { dailyPrimaryCoverage } from '../src/index.js';

i;
it('does not treat missing, unsafe or empty receipts as measured activity', () => {
  expect(dailyPrimaryCoverage('anime-list')?.status).toBe('unconfirmed');
  for (const count of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(dailyPrimaryCoverage('anime-list', { name: 'anime.completed', count })?.status).toBe(
      'unconfirmed',
    );
  }
});
