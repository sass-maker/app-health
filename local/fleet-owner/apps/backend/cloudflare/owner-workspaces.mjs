import { parseCloudWorkspace } from '../../web/src/features/readiness/scoreboard.ts';
import { validateWorkspace } from '../../web/src/features/app-store/domain.ts';
import { ownerEnvironment,productionSeedMatches } from '../lib/hosted-owner-identity.mjs';
import { jsonResponse, readJson } from './http.mjs';

export const workspaceLimit = 16 * 1024 * 1024;
const format = 'app-health.owner-workspace.v1';
const encoder = new TextEncoder();

async function digest(raw) {
  const result = await crypto.subtle.digest('SHA-256', encoder.encode(raw));
  return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join('');
}
function validateRaw(kind, raw) {
  if (typeof raw !== 'string') throw new Error('Workspace document required');
  if (kind === 'scoreboard') {parseCloudWorkspace(raw,true);return raw;}
  return JSON.stringify(validateWorkspace(JSON.parse(raw)));
}
async function currentWorkspace(bucket, key, identity, kind) {
  const object = await bucket.get(key);
  if (!object) return { revision: 0, raw: null, object: null };
  if (object.size > workspaceLimit) throw new Error('Stored workspace is too large');
  const record = await object.json();
  if (record?.format !== format || record.ownerStoreId !== identity || record.kind !== kind
    || !Number.isSafeInteger(record.revision) || record.revision < 1 || typeof record.raw !== 'string'
    || record.digest !== await digest(record.raw)) throw new Error('Stored workspace integrity failed');
  return { revision: record.revision, raw: record.raw, object };
}

export async function ownerWorkspaceRoute(request, env, kind, runtime) {
  if (ownerEnvironment(env.OWNER_STORE_ID) !== 'production') return jsonResponse(404, { error: 'route not found' });
  if (!['GET', 'PUT'].includes(request.method)) return jsonResponse(405, { error: 'method not allowed' });
  // The outer owner route already verified the production seed identity. Only
  // its explicitly read-only standby may read before the writer is activated.
  if (!(request.method==='GET'&&env.SITE_HEALTH_WRITER_ROLE==='production-standby'&&productionSeedMatches(env,runtime))&&!await env.DASHBOARD.getByName(env.OWNER_STORE_ID).writerAvailable()) {
    return jsonResponse(503, { error: 'Production workspace is not activated' });
  }
  const key = `owner-workspaces/${env.OWNER_STORE_ID}/${kind}.json`;
  const bucket = env.EVIDENCE;
  if (request.method === 'GET') {
    const { revision, raw } = await currentWorkspace(bucket, key, env.OWNER_STORE_ID, kind);
    return jsonResponse(200, { revision, raw });
  }
  const input = await readJson(request, workspaceLimit);
  let raw;
  try {
    if (!Number.isSafeInteger(input?.expectedRevision) || input.expectedRevision < 0 || input.expectedRevision >= Number.MAX_SAFE_INTEGER) {
      throw new Error('Invalid revision');
    }
    raw = validateRaw(kind, input.raw);
  } catch { return jsonResponse(400, { error: 'Invalid workspace document or revision' }); }
  const current = await currentWorkspace(bucket, key, env.OWNER_STORE_ID, kind);
  if (input.expectedRevision + 1 === current.revision && raw === current.raw) return jsonResponse(200, { revision: current.revision });
  if (input.expectedRevision !== current.revision) return jsonResponse(409, { error: 'Workspace changed on another device or tab' });
  const revision = current.revision + 1;
  const body = JSON.stringify({ format, ownerStoreId: env.OWNER_STORE_ID, kind, revision, raw, digest: await digest(raw) });
  if (encoder.encode(body).length > workspaceLimit) return jsonResponse(413, { error: 'Cloud workspace exceeds the 16 MiB limit' });
  const written = await bucket.put(key, body, { onlyIf: current.object ? { etagMatches: current.object.etag } : { etagDoesNotMatch: '*' } });
  if (!written) return jsonResponse(409, { error: 'Workspace changed on another device or tab' });
  return jsonResponse(200, { revision });
}
