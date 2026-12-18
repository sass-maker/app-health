import { ownerEnvironment,validDigest } from '../lib/hosted-owner-identity.mjs';
import { jsonResponse } from './http.mjs';

const maximumArchiveSize=16*1024*1024;
const archiveBindings={
  'historical-evidence':'SITE_HEALTH_HISTORICAL_ARCHIVE_SHA256',
  'current-sitemap-inventory':'SITE_HEALTH_SITEMAP_ARCHIVE_SHA256',
  'legacy-awareness':'SITE_HEALTH_LEGACY_AWARENESS_ARCHIVE_SHA256',
};
export const configuredArchives=env=>Object.keys(archiveBindings).filter(kind=>validDigest(env[archiveBindings[kind]]));

export async function ownerArchiveRoute(request,env,kind){
  if(ownerEnvironment(env.OWNER_STORE_ID)!=='production'||!Object.hasOwn(archiveBindings,kind))return jsonResponse(404,{error:'route not found'});
  if(request.method!=='GET')return jsonResponse(405,{error:'method not allowed'});
  if(new URL(request.url).search)return jsonResponse(404,{error:'route not found'});
  const digest=env[archiveBindings[kind]];
  if(!validDigest(digest))return jsonResponse(404,{error:'Archive not configured'});
  // The migration's only downloadable artifacts are pinned by operator-supplied
  // SHA-256 digests; no user-provided R2 lookup or listing is possible.
  const filename=`${kind}-${digest}.tar.gz`;
  const object=await env.EVIDENCE.get(`migration/2026-12-18/${filename}`);
  if(!object||object.size<1||object.size>maximumArchiveSize)return jsonResponse(503,{error:'Archive unavailable'});
  const data=await object.arrayBuffer();
  if(data.byteLength!==object.size||Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),byte=>byte.toString(16).padStart(2,'0')).join('')!==digest)return jsonResponse(503,{error:'Archive integrity verification failed'});
  return new Response(data,{headers:{'content-type':'application/gzip','content-length':String(data.byteLength),'content-disposition':`attachment; filename="${filename}"`,'cache-control':'private, no-store','x-content-type-options':'nosniff'}});
}
