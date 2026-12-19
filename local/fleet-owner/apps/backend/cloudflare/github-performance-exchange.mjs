import { createRemoteJWKSet, jwtVerify } from 'jose';
import { inventoryArtifactLimit,validateInventoryArtifact } from './sitemap-inventory.mjs';
import { hostedCollectorSeed, ownerEnvironment } from '../lib/hosted-owner-identity.mjs';
import { collectorFamilies, boundedCollectorBatch, collectorFeedLimit, collectorManifestLimit, qualifiedCollectorFeed, validateCollectorManifest, performanceAttemptHistory } from './staging-collector-feed.mjs';
import { jsonResponse, readJson } from './http.mjs';
import { uiSourceExchange } from './ui-source-feed.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { geoProviderBatchLimit } from './geo-provider-contract.mjs';
import { mcpHealthLimit, qualifyMcpHealth } from './mcp-health.mjs';

const issuer = 'https://token.actions.githubusercontent.com';
const jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`), {
  timeoutDuration: 5000, cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000,
});
const repository = 'sass-maker/app-health';
const repoId = '1306418865';
const ownerId = '305889503';
const ref = 'refs/heads/main';
const clockTolerance = 60;
const tokenLifetime = 600;
const prefix = '/_internal/fleet-collectors';
export const performanceTargetsPath = `${prefix}/performance/targets`;
export const performanceObservationsPath = `${prefix}/performance/observations`;
export const collectorAudience = (origin, method, pathname) => `${origin}${pathname}#${method}`;

function lane(identity,family) {
  const tier = ownerEnvironment(identity);
  if(family==='mcp-health')return tier==='production'?{
    repository:'sass-maker/saas-maker',repoId:'1167719851',environment:'fleet-production-mcp-health',
    workflow:`sass-maker/saas-maker/.github/workflows/mcp-production-monitor.yml@${ref}`,
  }:null;
  if(family==='index-followups')return tier==='production'?{environment:'fleet-production',workflow:`${repository}/.github/workflows/fleet-production-search-console.yml@${ref}`}:null;
  if(family==='geo')return tier==='production'?{environment:'fleet-production',workflow:`${repository}/.github/workflows/fleet-production-geo.yml@${ref}`}:null;
  if(family==='ui-source')return tier==='production'?{environment:'fleet-production',workflow:`${repository}/.github/workflows/fleet-production-ui-source.yml@${ref}`}:null;
  if (!tier||!collectorFamilies.includes(family)) return null;
  const file=family==='performance'?(tier==='staging'?'fleet-staging-collectors.yml':'fleet-production-performance.yml'):
    `fleet-${tier}-${family==='domains'?'domain-rating':family==='search'?'search-console':family==='seo-audit'?'seo-audit':'sitemap-inventory'}.yml`;
  return {environment:`fleet-${tier}`,workflow:`${repository}/.github/workflows/${file}@${ref}`};
}

export async function verifyCollectorToken(token, { origin, method, pathname, identity, family }, keyResolver = jwks) {
  const expected = lane(identity,family);
  if (!expected || typeof token !== 'string' || token.length > 16 * 1024) return false;
  const audience = collectorAudience(origin, method, pathname);
  try {
    const { payload } = await jwtVerify(token, keyResolver, { issuer, audience,
      algorithms: ['RS256'], requiredClaims: ['sub', 'iat', 'nbf', 'exp', 'jti'], clockTolerance,
    });
    const now = Math.floor(Date.now() / 1000);
    const expectedRepo=expected.repository??repository,expectedRepoId=expected.repoId??repoId;
    const subjects = [`repo:${expectedRepo}:environment:${expected.environment}`,
      `repo:sass-maker@${ownerId}/${expectedRepo.split('/')[1]}@${expectedRepoId}:environment:${expected.environment}`];
    const verified=payload.aud === audience && subjects.includes(payload.sub)
      && payload.repository === expectedRepo && payload.repository_id === expectedRepoId
      && payload.repository_owner === 'sass-maker' && payload.repository_owner_id === ownerId
      && payload.ref === ref && payload.ref_type === 'branch' && payload.environment === expected.environment
      && payload.workflow_ref === expected.workflow && ['schedule', 'workflow_dispatch'].includes(payload.event_name)
      && payload.runner_environment === 'github-hosted'
      && typeof payload.jti === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(payload.jti)
      && Number.isSafeInteger(payload.iat) && Number.isSafeInteger(payload.nbf) && Number.isSafeInteger(payload.exp)
      && payload.iat >= now - tokenLifetime - clockTolerance && payload.iat <= now + clockTolerance
      && payload.nbf <= payload.exp && payload.exp > payload.iat && payload.exp - payload.iat <= tokenLifetime;
    if(family==='index-followups'||family==='geo')return verified&&/^[1-9][0-9]{0,19}$/u.test(payload.run_id??'')&&typeof payload.run_id==='string'&&/^[1-9][0-9]{0,5}$/u.test(payload.run_attempt??'')&&typeof payload.run_attempt==='string'?`${payload.run_id}:${payload.run_attempt}`:false;
    if(family==='ui-source')return verified&&typeof payload.sha==='string'&&/^[a-f0-9]{40}$/.test(payload.sha)?payload.sha:false;
    if(family==='mcp-health')return verified&&typeof payload.sha==='string'&&/^[a-f0-9]{40}$/u.test(payload.sha)
      &&typeof payload.run_id==='string'&&/^[1-9][0-9]{0,19}$/u.test(payload.run_id)
      &&typeof payload.run_attempt==='string'&&/^[1-9][0-9]{0,5}$/u.test(payload.run_attempt)
      ?{sourceRevision:payload.sha,runId:payload.run_id,runAttempt:Number(payload.run_attempt)}:false;
    return verified;
  } catch (error) {
    if (error instanceof TypeError || ['ERR_JWKS_TIMEOUT', 'ERR_JWKS_INVALID', 'ERR_JOSE_GENERIC'].includes(error?.code)) {
      throw Object.assign(new Error('Collector authentication unavailable'), { statusCode: 503 });
    }
    return false;
  }
}

export async function collectorExchange(request, env, origin) {
  const { pathname, search } = new URL(request.url);
  const followup=pathname.match(/^\/_internal\/fleet-collectors\/(index-followups)\/(due|admit-surface|reserve|observations)$/);
  const mcpHealth=pathname.match(/^\/_internal\/fleet-collectors\/(mcp-health)\/(observations)$/);
  const route=followup??mcpHealth??pathname.match(/^\/_internal\/fleet-collectors\/(performance|domains|search|seo-audit|sitemap-inventory|ui-source|geo)\/(targets|observations|artifacts)$/);
  if(!route||search||(route[2]==='targets'?request.method!=='GET':request.method!=='POST'))return jsonResponse(404,{error:'route not found'});
  const family=route[1];
  if(route[2]==='artifacts'&&family!=='sitemap-inventory')return jsonResponse(404,{error:'route not found'});
  const identity = env.OWNER_STORE_ID;
  const tier = ownerEnvironment(identity);
  if(!lane(identity,family))return jsonResponse(404,{error:'route not found'});
  if ((tier === 'staging' && (env.SITE_HEALTH_WRITER_ROLE !== 'staging' || env.SITE_HEALTH_STAGING_COLLECTIONS !== '1'))
    || (tier === 'production' && (env.SITE_HEALTH_WRITER_ROLE !== 'active' || env.SITE_HEALTH_PRODUCTION_COLLECTIONS !== '1')) || !tier) {
    return jsonResponse(503, { error: 'Collector exchange unavailable' });
  }
  const authorization = request.headers.get('authorization');
  const token = authorization?.length <= 16 * 1024 + 7 ? authorization.match(/^Bearer ([A-Za-z0-9._-]+)$/)?.[1] : null;
  const verified=await verifyCollectorToken(token, { origin, method: request.method, pathname, identity, family });
  if (!verified) return jsonResponse(401, { error: 'Collector authentication required' });
  const dashboard=env.DASHBOARD.getByName(identity);
  const runtime=await dashboard.runtime();
  const digest = hostedCollectorSeed(env, runtime);
  if(family==='mcp-health'){
    if(!digest)return jsonResponse(503,{error:'Collector exchange unavailable'});
    if(request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return jsonResponse(415,{error:'MCP health observations require JSON'});
    const input=await readJson(request,mcpHealthLimit,{requireBody:true});
    const receipt=qualifyMcpHealth(input,verified);
    const state=await dashboard.publishMcpHealth(digest,receipt,verified);
    return state==='conflict'?jsonResponse(409,{error:'MCP health receipt is older or conflicts'}):jsonResponse(200,{accepted:true,state});
  }
  if (!digest || !env.COLLECTOR_TARGETS || !env.COLLECTOR_EXCHANGE) return jsonResponse(503, { error: 'Collector exchange unavailable' });
  if(family==='index-followups'){
    if(env.SITE_HEALTH_PRODUCTION_INDEX_FOLLOWUPS!=='1')return jsonResponse(503,{error:'Fixed cohort collection unavailable'});
    if(request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return jsonResponse(415,{error:'Fixed cohort operations require JSON'});
    const input=await readJson(request,48*1024);
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).sort().join(',')!==(route[2]==='observations'?'reservationId,result':''))return jsonResponse(400,{error:'Invalid fixed cohort request'});
    return jsonResponse(200,await dashboard.indexFollowupExchange(digest,verified,route[2],input));
  }
  if(family==='geo'){
    if(env.SITE_HEALTH_PRODUCTION_GEO_COLLECTIONS!=='1')return jsonResponse(503,{error:'GEO provider collection unavailable'});
    if(request.method==='GET')return jsonResponse(200,await dashboard.geoProviderExchange(digest,verified,'targets',null));
    if(request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return jsonResponse(415,{error:'GEO provider observations require JSON'});
    const input=await readJson(request,geoProviderBatchLimit);
    return jsonResponse(200,await dashboard.geoProviderExchange(digest,verified,'observations',input));
  }
  if(family==='ui-source')return uiSourceExchange(request,env,runtime,verified);
  const targetObject = await env.COLLECTOR_TARGETS.get(`collectors/${identity}/targets.json`);
  if (!targetObject || targetObject.size > collectorManifestLimit) return jsonResponse(503, { error: 'Collector targets unavailable' });
  const stored = validateCollectorManifest(await targetObject.json());
  if (stored.stageId !== identity || stored.seedDigest !== digest || targetObject.customMetadata?.policy!==snapshotDigest(stored)) return jsonResponse(503, { error: 'Collector targets unavailable' });
  const manifest = { format: stored.format, stageId: identity, seedDigest: digest,
    targets:{domains:[],search:[],performance:[],'seo-audit':[],'sitemap-inventory':[]} };
  manifest.targets[family]=(stored.targets[family]??[]).map(row=>family==='domains'?{domain:row.domain}:family==='search'?{projectId:row.projectId,surfaceUrl:row.surfaceUrl,explicit:row.explicit}:family==='sitemap-inventory'?{projectId:row.projectId,surfaceUrl:row.surfaceUrl}:{projectId:row.projectId,url:row.url});
  if (request.method === 'GET') return jsonResponse(200, manifest);
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return jsonResponse(415, { error: 'Collector observations require application/json' });
  }
  if(route[2]==='artifacts'){
    const supplied=await readJson(request,inventoryArtifactLimit);
    const target=manifest.targets[family].find(row=>row.projectId===supplied?.projectId&&row.surfaceUrl===supplied?.surfaceUrl);
    let artifact;
    try{artifact=validateInventoryArtifact(supplied,{identity,seedDigest:digest,target,now:new Date().toISOString()});}
    catch{return jsonResponse(400,{error:'Invalid sitemap inventory artifact'});}
    const artifactDigest=await dashboard.publishInventoryArtifact(digest,artifact);
    return jsonResponse(200,{digest:artifactDigest});
  }
  const document = await readJson(request, collectorFeedLimit);
  const now = new Date().toISOString();
  let qualified;
  try {
    if (document?.family !== family || document.attemptCount !== undefined || document.attemptDigest !== undefined || document.fullAttempt !== undefined || document.selectiveAttempts !== undefined || document.completedCoverage !== undefined) throw new Error('Wrong family');
    qualified = qualifiedCollectorFeed(document, manifest, now);
  } catch { return jsonResponse(400, { error: 'Invalid collector observations' }); }
  const feed = { format: document.format, stageId: identity, seedDigest: digest,
    family, finishedAt: qualified.finishedAt, rows: Object.values(qualified.records),...(qualified.attemptProjectId?{attemptProjectId:qualified.attemptProjectId}:{}) };
  const key = `collectors/${identity}/${digest}/${family}.json`;
  const bucket = env.COLLECTOR_EXCHANGE;
  const current = await bucket.get(key);
  let previousDocument=null,previous=null;
  if(current && current.size<=collectorFeedLimit){
    try { previousDocument=await current.json(); }
    catch(error){if(!(error instanceof SyntaxError))throw error;}
    if(previousDocument&&(family!=='sitemap-inventory'||current.customMetadata?.qualifiedDigest===snapshotDigest(previousDocument))){
      try { previous=qualifiedCollectorFeed(previousDocument,manifest,now);if(previous.family!==family)previous=null; }
      catch { /* Invalid prior content can be replaced only under its current ETag. */ }
    }
  }
  const attemptDigest=snapshotDigest(feed);
  if(previous){
    if(previousDocument.attemptDigest===attemptDigest||snapshotDigest(previousDocument)===attemptDigest)return jsonResponse(200,{accepted:true});
    if(Date.parse(previous.finishedAt)>=Date.parse(qualified.finishedAt))return jsonResponse(409,{error:'Observation batch is older or conflicts'});
    for(const [id,row] of Object.entries(qualified.records)){
      if(previous.records[id]&&Date.parse(previous.records[id].observedAt)>=Date.parse(row.observedAt))return jsonResponse(409,{error:'Observation batch is older or conflicts'});
    }
  }
  const merged=Object.values({...previous?.records,...qualified.records});
  const header={...feed,attemptDigest,attemptCount:feed.rows.length};
  if(family==='performance'&&ownerEnvironment(identity)==='production')Object.assign(header,performanceAttemptHistory(qualified,previous,previousDocument,attemptDigest));
  let bounded;
  try{bounded=boundedCollectorBatch(header,merged);}catch{return jsonResponse(413,{error:'Collector observations exceed the upload limit'});}
  const {encoded,count}=bounded;
  if(count!==merged.length||new TextEncoder().encode(encoded).length>collectorFeedLimit)return jsonResponse(413,{error:'Collector observations exceed the upload limit'});
  const written = family==='sitemap-inventory'
    ? await dashboard.commitInventoryExchange(digest,merged,encoded,current?.etag??null)
    : await bucket.put(key,encoded,{onlyIf:current?{etagMatches:current.etag}:{etagDoesNotMatch:'*'}});
  if (!written) return jsonResponse(409, { error: 'Observation batch changed; retry' });
  return jsonResponse(200, { accepted: true });
}
