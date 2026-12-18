import { DurableObject } from 'cloudflare:workers';
import { refreshCampaigns,refreshWeekly,hostedWeeklyReport } from '../../../cloudflare/hosted-derived.mjs';
import { buildReadinessProjection } from '../../../lib/dashboard-backend/readiness.mjs';
export class DerivedFixture extends DurableObject {
  async fetch(request){
    const {now,action,week,authorized=true}=await request.json(),env=this.env,runtime={productionSeedDigest:env.TEST_SEED},catalog=env.TEST_CATALOG;
    const store={getMetadata:key=>{const row=this.ctx.storage.sql.exec('SELECT value FROM metadata WHERE key=?',key).toArray()[0];return row?{value:JSON.parse(row.value)}:null;},setMetadata:(key,value)=>this.ctx.storage.sql.exec('INSERT OR REPLACE INTO metadata VALUES (?,?)',key,JSON.stringify(value))};
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL)');
    try{
      if(action==='campaign')return Response.json({changed:await refreshCampaigns({env,runtime,catalog,store,now,authorized:()=>authorized}),result:store.getMetadata('campaign-reconciliation:portfolio')?.value});
      if(action==='weekly')return Response.json({changed:await refreshWeekly({env,runtime,store,now,authorized:()=>authorized,projection:()=>buildReadinessProjection({projects:catalog.projects,generatedAt:now})}),result:await hostedWeeklyReport(env,runtime,store)});
      if(action==='read')return Response.json(await hostedWeeklyReport(env,runtime,store,week));
      if(action==='legacy-weekly'){this.ctx.storage.sql.exec('DELETE FROM metadata WHERE key=?',`cloud:weekly-review-published:${week}`);store.setMetadata('cloud:weekly-review-latest',{week,generatedAt:now});return Response.json({ok:true});}
      if(action==='attempt'){store.setMetadata('cloud:campaign-attempt',{digest:env.SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST,state:'running',attempts:1,cycleStartedAt:now,lastAttemptAt:now});return Response.json({ok:true});}
      return Response.json({ok:false});
    }catch{return Response.json({error:'Unavailable'},{status:503});}
  }
}
export default {fetch(request,env){return env.DERIVED.getByName('fixture').fetch(request);}};
