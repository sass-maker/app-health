const API_BASE = (import.meta.env.VITE_APP_HEALTH_API as string | undefined) ?? '';
import {
  invalidateWorkspaceAuthorization,
  scopedRequest,
  rememberFleetMembership,
  updateWorkspaceRole,
  workspaceScope,
} from './workspace-scope.js';

export function apiUrl(path: string): URL {
  return new URL(path, API_BASE || window.location.origin);
}

const fleetMembershipHeader = 'x-app-health-fleet-membership';
export function hasFleetReadRevision(response: Response): boolean {
  return /^[0-9a-f]{64}$/.test(response.headers?.get(fleetMembershipHeader) ?? '');
}
function ownFleetRead(response: Response, epoch: number, operations: boolean) {
  const returned = response.headers?.get(fleetMembershipHeader) ?? null;
  const known = workspaceScope().fleetMembershipRevision;
  if ((known && returned !== known) || (returned !== null && !/^[0-9a-f]{64}$/.test(returned))) {
    invalidateWorkspaceAuthorization(epoch, operations);
    void response.body?.cancel().catch(() => {});
    return new Response(null, { status: 403 });
  }
  if (returned && response.ok) rememberFleetMembership(returned, epoch);
  return response;
}

export function ownerFetch(
  path: string | URL,
  ownerToken: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (ownerToken) headers.set('authorization', `Bearer ${ownerToken}`);
  const captured = workspaceScope();
  const target = typeof path === 'string' ? apiUrl(path) : path;
  if (
    captured.id &&
    !['/v1/workspaces', '/v1/invites/accept', '/v1/account/config'].includes(target.pathname) &&
    !target.pathname.startsWith('/v1/auth/')
  )
    headers.set('x-app-health-workspace', captured.id);
  const operations = target.pathname === '/v1/workspace/operations';
  const fleet = operations || target.pathname === '/v1/workspace/fleet-metrics';
  if (fleet && captured.fleetMembershipRevision)
    headers.set(fleetMembershipHeader, captured.fleetMembershipRevision);
  const controller = new AbortController();
  if (init.signal?.aborted) controller.abort(init.signal.reason);
  init.signal?.addEventListener('abort', () => controller.abort(init.signal?.reason), {
    once: true,
  });
  const release = scopedRequest(controller);
  return fetch(typeof path === 'string' && !API_BASE ? path : target, {
    ...init,
    headers: Object.fromEntries(headers),
    signal: controller.signal,
  })
    .then((response) => {
      if (captured.epoch !== workspaceScope().epoch)
        throw new DOMException('Workspace changed', 'AbortError');
      if (
        captured.role !== 'unknown' &&
        (response.status === 401 || (response.status === 403 && fleet))
      ) {
        invalidateWorkspaceAuthorization(captured.epoch, operations);
        return response;
      }
      updateWorkspaceRole(
        response.headers?.get('x-app-health-workspace-role') ?? null,
        captured.epoch,
      );
      return fleet ? ownFleetRead(response, captured.epoch, operations) : response;
    })
    .catch((error: unknown) => {
      if (
        fleet &&
        workspaceScope().epoch === captured.epoch &&
        workspaceScope().fleetMembershipRevision &&
        (!controller.signal.aborted || controller.signal.reason?.name === 'TimeoutError')
      )
        invalidateWorkspaceAuthorization(captured.epoch, operations);
      throw error;
    })
    .finally(() => {
      release();
    });
}
