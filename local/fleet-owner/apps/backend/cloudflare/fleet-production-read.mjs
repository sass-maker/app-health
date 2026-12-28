import { WorkerEntrypoint } from 'cloudflare:workers';
import { ownerEnvironment } from '../lib/hosted-owner-identity.mjs';
import { jsonResponse } from './http.mjs';

// Named service binding only. The public App Health Worker independently
// resolves the exact owner's account/workspace and current active membership.
export class FleetProductionRead extends WorkerEntrypoint {
  async dailyProductTotal(product){
    if(ownerEnvironment(this.env.OWNER_STORE_ID)!=='production'||this.env.SITE_HEALTH_WRITER_ROLE!=='active')return null;
    const service=product==='domain-inbox'?this.env.FLEET_MAIL_USAGE:product==='fleet-social'?this.env.FLEET_SOCIAL_USAGE:null;
    if(!service)return null;
    const result=await service.daily();
    if(!result||typeof result.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(result.date)||!Number.isSafeInteger(result.count)||result.count<0)return null;
    return {date:result.date,count:result.count};
  }
  async fleetOperations(projects){return this.#read('fleetOperations',projects,512*1024);}
  async fleetMetricSummary(catalogIds){return this.#read('fleetMetricSummary',catalogIds,131_072);}
  async #read(method,catalogIds,limit){
    try{
      if(ownerEnvironment(this.env.OWNER_STORE_ID)!=='production'||this.env.SITE_HEALTH_WRITER_ROLE!=='active'||!Array.isArray(catalogIds)||catalogIds.length>60)throw Error('Unavailable');
      const result=await this.env.DASHBOARD.getByName(this.env.OWNER_STORE_ID)[method](catalogIds);
      const body=JSON.stringify(result);
      if(new TextEncoder().encode(body).byteLength>limit)throw Error('Unavailable');
      return new Response(body,{headers:{'content-type':'application/json; charset=utf-8','cache-control':'private, no-store','x-content-type-options':'nosniff'}});
    }catch{return jsonResponse(503,{error:'Production Fleet metrics unavailable'});}
  }
}
