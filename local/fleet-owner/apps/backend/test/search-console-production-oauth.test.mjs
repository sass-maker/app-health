import test from 'node:test';
import assert from 'node:assert/strict';
import { refreshSearchConsoleToken,runProductionSearchOAuth } from '../../../scripts/run-production-search-oauth.mjs';

const scope='https://www.googleapis.com/auth/webmasters.readonly';
const names=['FLEET_PRODUCTION_GOOGLE_OAUTH_CLIENT_ID','FLEET_PRODUCTION_GOOGLE_OAUTH_CLIENT_SECRET','FLEET_PRODUCTION_GOOGLE_OAUTH_REFRESH_TOKEN'];
const env={FLEET_GOOGLE_AUTH_MODE:'oauth',FLEET_STAGE_ID:'production-fixture',SEARCH_CONSOLE_QUOTA_PROJECT:'synthetic-quota',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'synthetic-oidc',ACTIONS_ID_TOKEN_REQUEST_URL:'https://synthetic.example/'};
for(const [index,name] of names.entries())env[name]='synthetic-field-'+index;
const issued={access_token:'synthetic.access-token',token_type:'Bearer',expires_in:3600,scope};

test('production OAuth refresh uses the fixed endpoint, explicit form and read-only scope',async()=>{
  const token=await refreshSearchConsoleToken(env,async(url,options)=>{
    assert.equal(url,'https://oauth2.googleapis.com/token');
    assert.equal(options.method,'POST');assert.equal(options.redirect,'error');
    assert.equal(options.headers['content-type'],'application/x-www-form-urlencoded');
    assert.deepEqual(Object.fromEntries(options.body),{client_id:env[names[0]],client_secret:env[names[1]],refresh_token:env[names[2]],grant_type:'refresh_token',scope});
    return Response.json(issued);
  });
  assert.equal(token,issued.access_token);
});

test('missing credentials, invalid scope, status, body and token type all fail closed',async()=>{
  let called=false;
  await assert.rejects(refreshSearchConsoleToken({...env,[names[2]]:''},async()=>{called=true;}));
  assert.equal(called,false);
  for(const response of [
    Response.json({error:'synthetic'},{status:400}),
    Response.json({...issued,scope:'https://www.googleapis.com/auth/webmasters'}),
    Response.json({...issued,scope:scope+' openid'}),
    Response.json({...issued,token_type:'Basic'}),
    Response.json({...issued,access_token:'invalid\nheader'}),
    Response.json({...issued,access_token:'==='}),
    Response.json({...issued,access_token:'a=b'}),
    Response.json({...issued,expires_in:0}),
    Response.json({...issued,unexpected:'x'.repeat(40*1024)}),
    new Response('not JSON'),
  ])await assert.rejects(refreshSearchConsoleToken(env,async()=>response));
  const {scope:_,...noScope}=issued;
  await assert.rejects(refreshSearchConsoleToken(env,async()=>Response.json(noScope)));
});

test('mode is explicit and access token remains only in the existing collector child environment',async()=>{
  let fetched=0,spawned=0;
  const dependencies={fetchImpl:async()=>{fetched++;return Response.json(issued);},run:(program,args,options)=>{
    spawned++;
    assert.equal(program,process.execPath);assert.match(args[0],/run-staging-collector\.mjs$/);
    assert.deepEqual(args.slice(1),['search','targets.json','observations.json']);
    assert.ok(!args.includes(issued.access_token));
    for(const name of names)assert.equal(options.env[name],undefined);
    assert.equal(options.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,undefined);
    assert.equal(options.env.SEARCH_CONSOLE_QUOTA_PROJECT,'synthetic-quota');
    assert.equal(options.env.SEARCH_CONSOLE_ACCESS_TOKEN,issued.access_token);
    return {status:1}; // Partial collector status is preserved for OIDC publication.
  }};
  await assert.rejects(runProductionSearchOAuth(['targets.json','observations.json'],{...env,FLEET_GOOGLE_AUTH_MODE:'wif'},dependencies));
  await assert.rejects(runProductionSearchOAuth(['targets.json','observations.json'],{...env,FLEET_STAGE_ID:'staging-fixture'},dependencies));
  assert.equal(fetched,0);assert.equal(spawned,0);
  const {scope:_,...noScope}=issued;
  for(const invalid of [noScope,{...issued,access_token:'==='},{...issued,access_token:'a=b'}])await assert.rejects(runProductionSearchOAuth(['targets.json','observations.json'],env,{...dependencies,fetchImpl:async()=>Response.json(invalid)}));
  assert.equal(spawned,0);
  assert.equal(await runProductionSearchOAuth(['targets.json','observations.json'],env,dependencies),1);
  assert.equal(fetched,1);assert.equal(spawned,1);
});
