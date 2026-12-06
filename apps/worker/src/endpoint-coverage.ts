import { hashKey } from './crypto.js';

// The Food producer moved successful public GET/HEAD reads to Cloudflare HTTP analytics.
// Match the exact imported application and production environment without exposing their IDs.
const FOOD_PRODUCTION_DIGEST = 'aa4273ca2882855d2f00fdbd209f4be67a0ac63fd3999234b36ed777b6d3b8fb';
const FOOD_EDGE_CUTOVER = Date.parse('2026-12-04T17:15:51.773Z');
const publicProductRoutes = new Set([
  '/products/:id',
  '/products/:id.md',
  '/api/products/:id',
  '/api/products',
]);

export async function hasEdgeCountedSuccesses(
  appId: string,
  envId: string,
  windowEnd: number,
): Promise<boolean> {
  if (
    windowEnd <= FOOD_EDGE_CUTOVER ||
    !appId.startsWith('app-import-04c6') ||
    envId !== 'env-import-' + appId.slice('app-import-'.length)
  )
    return false;
  return (await hashKey(appId + '|' + envId)) === FOOD_PRODUCTION_DIGEST;
}

export function isEdgeCountedRoute(method: string, route: string): boolean {
  return (method === 'GET' || method === 'HEAD') && publicProductRoutes.has(route);
}
