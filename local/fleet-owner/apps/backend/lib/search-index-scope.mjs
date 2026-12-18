export function safeCoverageUrl(value, host = null) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || (host && url.hostname !== host)
      || !url.hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal)$/.test(url.hostname)
      || /^[\d.]+$/.test(url.hostname) || url.hostname.includes(':')) return null;
    url.hash = '';
    return url;
  } catch { return null; }
}
export function urlInCoverageScope(value, surfaceUrl) {
  const surface = safeCoverageUrl(surfaceUrl);
  const url = surface && safeCoverageUrl(value, surface.hostname);
  if (!url) return false;
  const prefix = surface.pathname.replace(/\/+$/, '');
  return !prefix || url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
}
