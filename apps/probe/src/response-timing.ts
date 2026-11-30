type HeaderValue = string | string[] | null | undefined;

/** Numeric duration of the total entry, or the largest duration when no total exists. */
export function parseServerTiming(header: HeaderValue): number | undefined {
  if (!header) return undefined;
  const values = (Array.isArray(header) ? header.join(',') : header).split(',');
  let total: number | undefined;
  let largest: number | undefined;
  for (const value of values) {
    const [name, ...params] = value.trim().split(';');
    const dur = params.map((param) => /^\s*dur=([0-9.]+)\s*$/.exec(param)?.[1]).find(Boolean);
    const parsed = dur === undefined ? NaN : Number(dur);
    if (!Number.isFinite(parsed)) continue;
    if (name?.trim() === 'total') total = parsed;
    largest = largest === undefined ? parsed : Math.max(largest, parsed);
  }
  const chosen = total ?? largest;
  return chosen === undefined ? undefined : Math.round(chosen * 10) / 10;
}

/** Keep the Cloudflare colo code and drop the individual request identifier. */
export function parseEdge(header: HeaderValue): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  return value ? /-([A-Z]{3})$/.exec(value.trim())?.[1] : undefined;
}
