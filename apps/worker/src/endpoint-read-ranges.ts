const HOUR = 3_600_000;
const SEVEN_DAYS = 7 * 24 * HOUR;

/** Only complete UTC hours are reportable outside the seven-day minute window. */
export function onlineEndpointWindow(from: number, to: number, now: number) {
  const minuteFrom = Math.floor((now - SEVEN_DAYS) / HOUR) * HOUR;
  const start = from < minuteFrom ? Math.ceil(from / HOUR) * HOUR : from;
  const end = to <= minuteFrom ? Math.floor(to / HOUR) * HOUR : to;
  if (end < start) return { from: to, to, minuteFrom };
  return { from: start, to: end, minuteFrom };
}

// Cover the interval with disjoint ranges. Daily/hourly interiors avoid reading
// every minute; minute edges keep the requested boundaries exact.
export function endpointReadRanges(from: number, to: number) {
  let ranges = [{ from, to, resolution: 60_000 }];
  for (const resolution of [86_400_000, 3_600_000]) {
    ranges = ranges.flatMap((range) => {
      if (range.resolution !== 60_000) return [range];
      const start = Math.ceil(range.from / resolution) * resolution;
      const end = Math.floor(range.to / resolution) * resolution;
      if (start >= end) return [range];
      return [
        ...(range.from < start ? [{ ...range, to: start }] : []),
        { from: start, to: end, resolution },
        ...(end < range.to ? [{ ...range, from: end }] : []),
      ];
    });
  }
  return ranges;
}
