import { WINDOW_MS } from '@app-health/contracts';
import { describe, expect, it } from 'vitest';
import { endpointReadRanges, onlineEndpointWindow } from '../src/endpoint-read-ranges.js';

const hour = 3_600_000;
const minute = 60_000;
const cutoff = Date.UTC(2026, 10, 15, 15);
const now = cutoff + 7 * 24 * hour + 29 * minute;

describe('online endpoint windows', () => {
  it('keeps both current endpoint dashboard windows inside exact minute retention', () => {
    for (const duration of Object.values(WINDOW_MS)) {
      const from = now - 2 * duration;
      expect(onlineEndpointWindow(from, now, now)).toEqual({ from, to: now, minuteFrom: cutoff });
    }
  });
  it('keeps completed historical hours and every recent minute', () => {
    const from = cutoff - 75 * minute;
    const to = cutoff + 25 * minute;
    const effective = onlineEndpointWindow(from, to, now);
    expect(effective).toEqual({ from: cutoff - hour, to, minuteFrom: cutoff });
    expect(endpointReadRanges(effective.from, effective.to)).toEqual([
      { from: cutoff - hour, to: cutoff, resolution: hour },
      { from: cutoff, to, resolution: minute },
    ]);
    expect(onlineEndpointWindow(cutoff + minute, to, now).from).toBe(cutoff + minute);
    expect(onlineEndpointWindow(cutoff - hour, cutoff, now)).toEqual({
      from: cutoff - hour,
      to: cutoff,
      minuteFrom: cutoff,
    });
  });
  it('returns only the included UTC hours for an old India day and no coverage for a partial hour', () => {
    const from = Date.UTC(2026, 9, 2, 18, 30);
    const to = from + 24 * hour;
    expect(onlineEndpointWindow(from, to, now)).toEqual({
      from: from + 30 * minute,
      to: to - 30 * minute,
      minuteFrom: cutoff,
    });
    expect(onlineEndpointWindow(from, from + 2 * minute, now)).toEqual({
      from: from + 2 * minute,
      to: from + 2 * minute,
      minuteFrom: cutoff,
    });
  });
});
