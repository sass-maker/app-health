import { BrandState as Brand,DashboardState as Dashboard } from '../../../cloudflare/objects.mjs';
import { productionWriterActive } from '../../../lib/hosted-owner-identity.mjs';

export class DashboardState extends Dashboard {
  runtime(){return {ownerStoreId:this.env.OWNER_STORE_ID,productionSeedDigest:'a'.repeat(64),productionActivationDigest:'b'.repeat(64),revision:2,productionActivationRevision:2,catalog:this.env.TEST_CATALOG_REF};}
  writerAvailable(){return productionWriterActive(this.env,this.runtime());}
  projectedBrandReadings(){return this.dashboardStore().getMetadata('cloud:brand-api-readiness')?.value??null;}
}
export class BrandState extends Brand {
  brandNow(){return this.testClock??super.brandNow();}
  clock(value){this.testClock=value;return true;}
  async alarm(){/* The fixture calls the exact cadence step explicitly. */}
  projectedReadings(){return this.env.DASHBOARD.getByName(this.env.OWNER_STORE_ID).projectedBrandReadings();}
  step(){return this.brandCadence.step(async()=>{});}
  async parkedAlarm(){const at=await this.ctx.storage.getAlarm();await this.ctx.storage.deleteAlarm();return at;}
  reserveAggregate(){return this.env.DASHBOARD.getByName(this.env.OWNER_STORE_ID).reserveHostedBrandPublication('a'.repeat(64));}
  async publishAggregate(revision,rows){return this.env.DASHBOARD.getByName(this.env.OWNER_STORE_ID).publishHostedBrandReadings('a'.repeat(64),revision,rows);}
  interrupted(){
    const id=this.store.startCollection('fixture','hackernews','interrupted fixture',new Date(this.brandNow()).toISOString());
    this.database.prepare("INSERT OR IGNORE INTO collection_runs(id,project_id,source,query,status,started_at) VALUES('historical','fixture','website','historical imported unknown','running',?)").run(new Date(this.brandNow()).toISOString());
    return id;
  }
  floodHistory(){for(let i=0;i<31;i++){const id=this.store.startCollection('fixture','hackernews','synthetic failure',new Date(this.brandNow()).toISOString());this.store.finishCollection(id,{status:'error',errorMessage:'Synthetic source unavailable'},new Date(this.brandNow()).toISOString());}return true;}
  journal(){return this.database.prepare('SELECT * FROM _cloud_brand_active ORDER BY id').all();}
}
export default {async fetch(request,env){
  const brand=env.BRAND.getByName(env.OWNER_STORE_ID);
  if(new URL(request.url).pathname==='/__test'){
    const {method,args=[]}=await request.json();
    try{return Response.json({result:await brand[method](...args)});}catch(error){return Response.json({error:error.message},{status:409});}
  }
  return brand.route(request,env.TEST_PROJECTS);
}};
