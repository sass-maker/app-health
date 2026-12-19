import { createAccessAuthorizer, hostedConfiguration, AccessKeysUnavailable } from '../lib/dashboard-backend/access-authorization.mjs';
import { readEvidence } from './evidence.mjs';
import { jsonResponse } from './http.mjs';
import { seedStaging, seedProduction } from './staging-seed.mjs';
import { activateProduction } from './production-activation.mjs';
import { ownerEnvironment, productionSeedMatches, productionWriterActive, validDigest } from '../lib/hosted-owner-identity.mjs';
import { syncStagingCollectorFeed } from './staging-collector-feed.mjs';
import { collectorExchange } from './github-performance-exchange.mjs';
import { ownerWorkspaceRoute } from './owner-workspaces.mjs';
import { configuredArchives,ownerArchiveRoute } from './owner-archives.mjs';
export { DashboardState, BrandState, AppStoreState } from './objects.mjs';
export { FleetProductionRead } from './fleet-production-read.mjs';
export { FleetOwnerMcp } from './fleet-owner-mcp.mjs';

// Cache only verified configuration and public JWKS state, never a principal
// or an authorization decision from a request.
let authorization;
function authorizer(config) {
  const key = JSON.stringify(config);
  if (authorization?.key !== key) authorization = { key, verify:createAccessAuthorizer(config) };
  return authorization.verify;
}
export default {
  async scheduled(_event, env) {
    await seedStaging(env);
    await seedProduction(env);
    await activateProduction(env);
    if(env.SITE_HEALTH_WRITER_ROLE==='active'&&ownerEnvironment(env.OWNER_STORE_ID)==='production'){
      try{await env.APP_STORE.getByName(env.OWNER_STORE_ID).scheduleAutomaticResearch();}
      catch{console.warn('App Store automatic research scheduling unavailable');}
      try{await env.BRAND.getByName(env.OWNER_STORE_ID).scheduleHostedBrand();}
      catch{console.warn('Hosted brand scheduling unavailable');}
      if(env.ANALYTICS_SQL){try{await env.DASHBOARD.getByName(env.OWNER_STORE_ID).scheduleHostedSpend();}
      catch{console.warn('Hosted spend analytics scheduling unavailable');}}
    }
    await syncStagingCollectorFeed(env);
    if(env.SITE_HEALTH_WRITER_ROLE==='active'&&ownerEnvironment(env.OWNER_STORE_ID)==='production'&&(env.SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST||env.SITE_HEALTH_PRODUCTION_WEEKLY_IMPORT_DIGEST)){
      try{await env.DASHBOARD.getByName(env.OWNER_STORE_ID).scheduleHostedDerived();}catch{console.warn('Hosted derived evidence scheduling unavailable');}
    }
  },
  async fetch(request,env) {
    try {
      const config = hostedConfiguration({ ...env, SITE_HEALTH_HOSTED:'1' });
      if (!config || !env.OWNER_STORE_ID) return jsonResponse(503,{error:'Hosted owner configuration unavailable'});
      const url = new URL(request.url);
      if (url.origin !== config.origin) return jsonResponse(403,{error:'Unknown dashboard host'});
      if (/^\/_internal(?:\/|$)/.test(url.pathname)) return await collectorExchange(request, env, config.origin);
      const authorize = authorizer(config);
      const principal = await authorize({headers:{host:url.host,'cf-access-jwt-assertion':request.headers.get('cf-access-jwt-assertion')}});
      if (!principal) return jsonResponse(401,{error:'owner authentication required'});
      if (!['GET','HEAD'].includes(request.method)) {
        if(env.SITE_HEALTH_WRITER_ROLE!=='active')return jsonResponse(503,{error:'Staging and read-only writes are disabled'});
        if (request.headers.get('origin') !== config.origin || !['same-origin','same-site','none',null].includes(request.headers.get('sec-fetch-site'))) return jsonResponse(403,{error:'Unknown dashboard origin'});
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return jsonResponse(415,{error:'Browser mutations require application/json'});
        if (!await env.DASHBOARD.getByName(env.OWNER_STORE_ID).writerAvailable()) return jsonResponse(503,{error:'Production writer is not activated'});
      }
      const mountedApi = url.pathname === '/api/dashboard' || url.pathname.startsWith('/api/dashboard/');
      if (mountedApi) {
        url.pathname = url.pathname.slice('/api/dashboard'.length) || '/';
        request = new Request(url,request);
      }
      // R2 has no public route. Even an authenticated owner must use an
      // attributed evidence manifest; paths never become arbitrary object keys.
      if (/^\/(?:r2|evidence|internal|migration)(?:\/|$)/.test(url.pathname)) return jsonResponse(404,{error:'route not found'});
      const staging = ownerEnvironment(env.OWNER_STORE_ID) === 'staging';
      const stagingSeed = env.SITE_HEALTH_STAGING_SEED_DIGEST;
      const production = ownerEnvironment(env.OWNER_STORE_ID) === 'production';
      const stagedRuntime = staging || production ? await env.DASHBOARD.getByName(env.OWNER_STORE_ID).runtime() : null;
      if (production && !productionSeedMatches(env, stagedRuntime)) return jsonResponse(503,{error:'Production import is pending'});
      if (staging && (!validDigest(stagingSeed) || env.SITE_HEALTH_WRITER_ROLE !== 'staging' || stagedRuntime?.stagingSeedDigest !== stagingSeed)) return jsonResponse(503,{error:'Staging import is pending'});
      const archive = url.pathname.match(/^\/v1\/owner-archives\/(historical-evidence|current-sitemap-inventory|legacy-awareness)$/);
      if(archive)return await ownerArchiveRoute(request,env,archive[1]);
      const workspace = url.pathname.match(/^\/v1\/owner-workspaces\/(scoreboard|app-store)$/);
      if (workspace) return await ownerWorkspaceRoute(request, env, workspace[1], stagedRuntime);
      if (mountedApi || url.pathname === '/health' || url.pathname.startsWith('/v1/')) {
        if (url.pathname.startsWith('/v1/seo/app-store/')) return env.APP_STORE.getByName(env.OWNER_STORE_ID).route(request);
        const dashboard = env.DASHBOARD.getByName(env.OWNER_STORE_ID);
        const runtime = stagedRuntime ?? await dashboard.runtime();
        if (url.pathname === '/health') return dashboard.route(request,runtime,[]);
        if (!runtime) return jsonResponse(503,{error:'Runtime evidence manifest unavailable'});
        const catalog = (await readEvidence(env.EVIDENCE,runtime.catalog,'catalog')).payload;
        if (!Array.isArray(catalog.projects) || !Array.isArray(catalog.collections)) return jsonResponse(503,{error:'Runtime catalog unavailable'});
        if (url.pathname === '/v1/brand-evidence/projects' || /^\/v1\/projects\/[^/]+\/brand-evidence(?:\/|$)/.test(url.pathname)) return env.BRAND.getByName(env.OWNER_STORE_ID).route(request,catalog.projects);
        return dashboard.route(request,runtime,catalog.projects,catalog.collections);
      }
      if (!['GET','HEAD'].includes(request.method)) return jsonResponse(405,{error:'method not allowed'});
      let asset = await env.ASSETS.fetch(request);
      if (production && request.method === 'GET' && asset.ok && asset.headers.get('content-type')?.includes('text/html')) {
        asset = new HTMLRewriter().on('head', {element(element) {
          const workspaceMode=productionWriterActive(env,stagedRuntime)?'production':'production-read-only';
          element.append(`<meta name="app-health-owner-workspaces" content="${workspaceMode}">`, {html:true});
          const archives=configuredArchives(env);
          if(archives.length)element.append(`<meta name="app-health-owner-archives" content="${archives.join(' ')}">`,{html:true});
        }}).transform(asset);
      }
      const headers = new Headers(asset.headers);
      headers.set('cache-control','private, no-store'); headers.set('x-content-type-options','nosniff');
      return new Response(asset.body,{status:asset.status,statusText:asset.statusText,headers});
    } catch (error) {
      if (error instanceof AccessKeysUnavailable) return jsonResponse(503,{error:'Owner authentication temporarily unavailable'});
      // Never return provider exceptions, private paths, credentials or SQL.
      return jsonResponse(error.statusCode ?? 503,{error: error.statusCode && error.statusCode < 500 ? error.message : 'Site Health cloud service unavailable'});
    }
  },
};
