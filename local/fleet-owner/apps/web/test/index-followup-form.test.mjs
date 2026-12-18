import test from 'node:test';
import assert from 'node:assert/strict';
import { submitIndexFollowup } from '../src/lib/index-followup-form.mjs';
test('existing cohort stays readable and editable for a new fixed measurement',async()=>{
 const fields={id:{value:'old'},revision:{value:'a'.repeat(40)},urls:{value:'https://fixture.example/'},submit:{disabled:false},message:{textContent:''},projectId:'fixture'};
 const requests=[],api=async(path,options)=>{requests.push({path,...JSON.parse(options.body)});return requests.length===1?{created:false,total:1,baselineStatus:'complete',rounds:[{days:3,status:'missed'}]}:{created:true,total:1};};
 await submitIndexFollowup(fields,api);assert.equal(fields.submit.disabled,false);assert.match(fields.message.textContent,/day 3 missed/);
 fields.id.value='new';await submitIndexFollowup(fields,api);assert.equal(requests[1].id,'new');assert.match(fields.message.textContent,/1 URLs queued/);assert.equal(fields.submit.disabled,true);
});
