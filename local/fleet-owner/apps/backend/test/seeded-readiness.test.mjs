import assert from 'node:assert/strict';
import test from 'node:test';
import {qualifiedSeededReadiness} from '../lib/dashboard-backend/seeded-readiness.mjs';
import {httpReadinessObservations} from '../cloudflare/http-collectors.mjs';
const row={projectId:'fixture',source:'app-health.browser-report',id:'monthly-browser-proxy',observedAt:'2026-12-18T00:00:00Z',value:9};

test('seeded readiness rejects invalid identifiers and conflicting browser duplicates',()=>{
  for(const invalid of [{...row,id:undefined},{...row,id:'monthly-local-proxy'},{...row,source:'search',id:''}])assert.throws(()=>qualifiedSeededReadiness([invalid],{strict:true}),/runtime evidence/);
  for(const rows of [[row,{...row,value:3}],[{...row,value:3},row]]){
    assert.throws(()=>qualifiedSeededReadiness(rows,{strict:true}),/Conflicting seeded browser metric identity/);
    assert.deepEqual(qualifiedSeededReadiness(rows),[]);
  }
  assert.deepEqual(qualifiedSeededReadiness([row,{...row}]),[row]);
});

test('legacy unsupported and conflicting browser metrics do not enter readiness without a hosted observation',async()=>{
  const invalid={...row,id:undefined};
  const historical={...row,observedAt:'2026-12-17T00:00:00Z',value:4};
  const filtered=await httpReadinessObservations({getMetadata:()=>null},null,[],[invalid,{...row,id:'monthly-local-proxy'},historical,row,{...row,value:3}]);
  assert.deepEqual(filtered,[historical]);
});
