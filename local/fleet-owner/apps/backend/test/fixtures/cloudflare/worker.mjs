import worker, { DashboardState as Dashboard, BrandState as Brand, AppStoreState as AppStore } from '../../../cloudflare/worker.mjs';
import { durableSqlDatabase, durableTransaction } from '../../../cloudflare/sql-adapter.mjs';
import { DurableJobs } from '../../../cloudflare/jobs.mjs';
import { exportStoreSnapshot,importStoreSnapshot } from '../../../lib/store-snapshot.mjs';
import { SqlDashboardStore } from '../../../lib/dashboard-backend/store-core.mjs';
import dashboardSchema from '../../../lib/dashboard-backend/migrations/001-initial.sql';
import { emptyReadinessState } from '../../../lib/dashboard-backend/readiness-model.mjs';
import { commitOwnerWorkspaceRecord } from '../../../cloudflare/owner-workspaces.mjs';
import { DurableObject,WorkerEntrypoint } from 'cloudflare:workers';
export { FleetOwnerMcp,FleetProductionRead } from '../../../cloudflare/worker.mjs';
export class DashboardState extends Dashboard {
  constructor(ctx,env){
    const binding=env.TEST_SPEND_ANALYTICS==='1'?{query:async ({query,params})=>{
      const key='test-spend-query-count',previous=await env.EVIDENCE.get(key);
      await env.EVIDENCE.put(key,String(Number(previous?await previous.text():0)+1));
      const start=Date.parse(params.start),count=Math.floor((Date.parse(params.end)-start)/86_400_000)+1;
      const data=Array.from({length:count},(_,index)=>({day:new Date(start+index*86_400_000).toISOString().slice(0,10),...(query.includes('workersInvocations')?{requests:index?0:8_000_000,cpuMs:index?0:130_000_000.25}:{reads:index?0:6_000_000_000,writes:index?0:12_000_000})}));
      return {rows:data.length,data};
    }}:undefined;
    super(ctx,binding?{...env,ANALYTICS_SQL:binding}:env);
  }
  activeWriter(){return this.env.SITE_HEALTH_WRITER_ROLE === 'active' && (!this.env.OWNER_STORE_ID || this.env.OWNER_STORE_ID === 'fixture') || super.activeWriter();}
  now(){return this.readOnlyDashboardStore()?.getMetadata('test:clock')?.value??super.now();}
  async scheduleJobs(){this.scheduleCalls=(this.scheduleCalls??0)+1;if(this.env.TEST_PARK_BACKGROUND_ALARMS==='1')throw new Error('Unexpected scheduler initialization during named MCP read');if(this.dashboardStore()?.getMetadata('test:fail-schedule')?.value){this.dashboardStore().setMetadata('test:fail-schedule',false);throw new Error('Synthetic scheduling failure');}if(this.dashboardStore()?.getMetadata('test:pause')?.value){await this.ctx.storage.deleteAlarm();return;}return super.scheduleJobs();}
  async alarm(){if(this.env.TEST_PARK_BACKGROUND_ALARMS==='1')return;this.lastAlarm=super.alarm();return this.lastAlarm;}
  runAlarm(){return this.alarm();}
  idle(){return this.lastAlarm??Promise.resolve();}
  alarmAt(){return this.ctx.storage.getAlarm();}
  async startPinned(input){const runtime=this.runtime();const catalog=(await this.env.EVIDENCE.get(`evidence/catalog/${runtime.catalog.digest}.json`));return this.enqueueHttp(input,runtime,(await catalog.json()).payload.projects);}
  prepareMcpColdProbe(snapshot){
    if(this.env.TEST_PARK_BACKGROUND_ALARMS!=='1')throw new Error('Synthetic probe configuration required');
    const transaction=durableTransaction(this.ctx.storage);
    new SqlDashboardStore({database:this.database,transaction,migrationSql:dashboardSchema});
    importStoreSnapshot(this.database,transaction,snapshot,'dashboard');
    this.database.exec("CREATE TABLE _cloud_schedules(family TEXT PRIMARY KEY,next_due INTEGER NOT NULL,cadence INTEGER NOT NULL)");
    this.database.prepare("INSERT INTO _cloud_schedules VALUES(?,?,?)").run('clarity',123456,86400000);
    return true;
  }
  failDashboardInitialization(){
    const exec=this.database.exec.bind(this.database);
    this.database.exec=sql=>{if(sql.includes("CREATE TABLE IF NOT EXISTS _cloud_publications"))throw new Error("Synthetic schema failure");return exec(sql);};
    try{this.runtime();return false;}catch(error){return error.message==="Synthetic schema failure";}finally{this.database.exec=exec;}
  }
  async recoverDashboardInitialization(){await this.route(new Request("https://fixture.example/v1/projects"),null,[]);return this.dashboardJobs().nextAlarm()===null&&this.database.prepare("SELECT name FROM sqlite_schema WHERE name='_cloud_schedules'").get()?.name==="_cloud_schedules";}
  seedOperationsHistory(){this.readOnlyDashboardStore().setMetadata('campaign-reconciliation:portfolio',{state:'succeeded',lastSuccessAt:'2026-10-01T00:00:00.000Z',counts:{verified:1},items:[]});return true;}
  mcpReadOnlyTables(){return durableTransaction(this.ctx.storage)(()=>exportStoreSnapshot(this.database,'dashboard')).tables;}
  mcpReadOnlyState(){const names=this.database.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row=>row.name);return this.ctx.storage.getAlarm().then(alarm=>({names,alarm,scheduleCalls:this.scheduleCalls??0,schedules:names.includes('_cloud_schedules')?this.database.prepare('SELECT * FROM _cloud_schedules ORDER BY family').all():[]}));}
  control(){return {publications:this.database.prepare('SELECT * FROM _cloud_publications ORDER BY job_id,batch_id').all(),schedules:this.database.prepare('SELECT * FROM _cloud_schedules ORDER BY family').all(),metadata:this.dashboardStore().listMetadata()};}

  async interleavedCatalog(firstHasProject) {
    const project={id:'fixture',name:'Fixture',status:'active',lifecycle:{status:'active'}};
    let admit,release;
    const admitted=new Promise(resolve=>{admit=resolve;});
    const released=new Promise(resolve=>{release=resolve;});
    const body=new ReadableStream({async start(controller){admit();await released;controller.enqueue(new TextEncoder().encode(JSON.stringify({expectedRevision:0,idempotencyKey:'interleave',state:emptyReadinessState()})));controller.close();}});
    const pending=this.route(new Request('https://fixture.example/v1/readiness/fixture',{method:'PUT',body,duplex:'half'}),null,firstHasProject?[project]:[]);
    await admitted;
    const other=await this.route(new Request('https://fixture.example/v1/projects'),null,firstHasProject?[]:[project]);
    const otherProjects=await other.json();
    release();
    const result=await pending;
    return {status:result.status,body:await result.json(),otherProjects};
  }
  test(action, value) {
    if (action === 'readMetadata') return this.dashboardStore().getMetadata(value);
    if (action === 'deleteMetadata'){this.database.prepare('DELETE FROM local_metadata WHERE key=?').run(value);return true;}
    if (action === 'metadata') return this.dashboardStore().setMetadata(value.key,value.value);
    if (action === 'events') return this.dashboardStore().listEvents();
    if (action === 'append') return this.dashboardStore().append(value);
    if (action === 'project') { this.dashboardStore().projects=value; return true; }
    if (action === 'rollback') return this.transaction(() => { this.dashboardStore().setMetadata('rollback',true); throw new Error('Synthetic rollback'); });
    if (action === 'evict') this.ctx.abort('Synthetic eviction');
  }
}
export class BrandState extends Brand {}
export class AppStoreState extends AppStore {
  cadenceNow(){return this.testCadenceClock??super.cadenceNow();}
  setCadenceClock(value){this.testCadenceClock=value;this.store.now=()=>this.cadenceNow();return true;}
  runCadenceStep(){return this.cadence.step();}
  runCadenceAlarm(){return this.alarm();}
  cadenceState(){return this.cadence.state();}
  restoreCadenceState(value){this.cadence.save(value);return true;}
  raceCadencePublication(value){
    const original=this.cadence.write.bind(this.cadence);
    this.cadence.write=async(state,record,workspace)=>{
      this.cadence.write=original;
      if(await commitOwnerWorkspaceRecord(this.env,'app-store',record,JSON.stringify(value))===null)throw new Error('Synthetic owner race failed');
      return original(state,record,workspace);
    };
    return true;
  }
  async cadenceAlarm(){const at=await this.ctx.storage.getAlarm();await this.ctx.storage.deleteAlarm();return at;}
}
export class JobState extends DurableObject {
  constructor(ctx,env) { super(ctx,env); this.database=durableSqlDatabase(ctx.storage); this.transaction=durableTransaction(ctx.storage); this.clock=0; this.jobs=new DurableJobs(this.database,this.transaction,{now:()=>this.clock,leaseMs:1000}); }
  test(action, args) { if (action==='clock') {this.clock=args;return true;} return this.jobs[action](...args); }
}
export class TestFleetSocialUsageAggregate extends WorkerEntrypoint {
  async read(...args){
    if(this.env.TEST_FLEET_SOCIAL_USAGE!=='1'||args.length)throw Error('Invalid synthetic ledger call');
    const key='test-fleet-social-read-count';
    const previous=await this.env.EVIDENCE.get(key);
    await this.env.EVIDENCE.put(key,String(Number(previous?await previous.text():0)+1));
    const observedAt=new Date().toISOString(),windowStart=new Date(Date.parse(observedAt)-30*86400000).toISOString();
    const absent=await this.env.EVIDENCE.get('test-fleet-social-disabled');
    return {format:'app-health.fleet-social.aggregate.v1',source:'fleet-social.aggregate-ledger',status:absent?'unavailable':'available',reason:absent?'disabled':'measured',count:absent?null:3,unit:'users',actionEvents:absent?null:8,observedAt,windowStart,windowEnd:observedAt,window:`${windowStart} to ${observedAt}`,sampled:false,gap:'Synthetic distinct account and retained workflow-event proxy.'};
  }
}
export default {
  async fetch(request,env) {
    const path = new URL(request.url).pathname;
    if(path==='/__test-fleet-metrics')return env.FLEET_PRODUCTION_READ.fleetMetricSummary(await request.json());
    if(path==='/__test-fleet-operations')return env.FLEET_PRODUCTION_READ.fleetOperations(await request.json());
    if(path==='/__test-owner-mcp')return env.FLEET_OWNER_MCP.handle(new Request(request.headers.get('x-fixture-mcp-target')??'https://mcp.sassmaker.com/fleet-owner/mcp',request));
    if (path === '/__test-scheduled') {
      try {
        await worker.scheduled(null,env);
        return new Response(null,{status:204});
      } catch {
        return new Response(null,{status:503});
      }
    }
    if (path !== '/__test') return worker.fetch(request,env);
    const { binding='DASHBOARD', name='fixture', method, args=[] }=await request.json();
    try { return Response.json({result:await env[binding].getByName(name)[method](...args)}); }
    catch(error) {return Response.json({error:error.message},{status:409});}
  }
};
