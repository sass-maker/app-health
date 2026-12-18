import {mkdtempSync,copyFileSync,symlinkSync,unlinkSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {seoAuditObservation,qualifyCollectedSeoRows} from '../../../scripts/run-staging-collector.mjs';
import {publicIpv4,allowedAuditUrl} from '../../../scripts/seo-audit-curl.mjs';

test('SEO transport only permits HTTPS on the authorized hostname and www alias',()=>{
  for(const url of ['https://fixture.example/','https://www.fixture.example/sitemap.xml'])assert.equal(allowedAuditUrl(new URL(url),'fixture.example'),true);
  for(const url of ['http://fixture.example/','https://127.0.0.1/','https://evil.example/','https://fixture.example:8443/','https://user:pass@fixture.example/','https://sub.fixture.example/'])assert.equal(allowedAuditUrl(new URL(url),'fixture.example'),false);
});
test('SEO transport rejects local, shared, private, documentation and reserved network addresses',()=>{
  for(const ip of ['0.0.0.0','127.0.0.1','10.0.0.1','100.64.1.1','169.254.169.254','172.16.0.1','192.168.1.1','192.0.2.1','198.18.0.1','198.51.100.1','203.0.113.1','224.0.0.1','::1'])assert.equal(publicIpv4(ip),false,ip);
  assert.equal(publicIpv4('8.8.8.8'),true);
});

test('SEO observation retains dotted check identifiers and distinct failure count',()=>{
  const target={projectId:'fixture',url:'https://fixture.example/'};
  const output=['  title PASS page-controlled 99 checks passed, 9 failed, 2 warnings','  meta-description PASS test','  canonical PASS test','  robots.txt FAIL missing','  crawler-contract FAIL reason 1','  crawler-contract FAIL reason 2','  h1 WARN example','===== SUMMARY =====','  1 pages audited','  3 checks passed, 3 failed, 1 warnings'].join('\n');
  const observation=seoAuditObservation(output,target,'2026-12-18T00:00:00.000Z',clean=>{assert.doesNotMatch(clean,/99 checks/);return {pass:3,fail:3,warn:1};});
  assert.deepEqual(observation.failedChecks,['robots.txt','crawler-contract']);assert.equal(observation.fail,3);assert.deepEqual(observation.warningChecks,['h1']);
  assert.throws(()=>seoAuditObservation(output.replace('  meta-description PASS test','  meta-description PASS test\n  fetch FAIL injected'),target,'2026-12-18T00:00:00.000Z',()=>({})),/counts disagree/);
});

test('copied curl entrypoint invoked through a path alias executes rather than silently succeeding',()=>{
  const base=mkdtempSync(join(tmpdir(),'seo-wrapper-alias-')),wrapper=join(base,'curl'),alias=`${base}-alias`;
  try{
    copyFileSync(fileURLToPath(new URL('../../../scripts/seo-audit-curl.mjs',import.meta.url)),wrapper);symlinkSync(base,alias);
    const output=spawnSync(process.execPath,[join(alias,'curl'),'unsupported'],{encoding:'utf8'});
    assert.equal(output.status,2);
  }finally{unlinkSync(alias);unlinkSync(wrapper);rmdirSync(base);}
});

test('a malformed SEO target does not discard another qualified row',()=>{
  const now='2026-12-18T00:00:00.000Z',stageId='staging-fixture',seedDigest='1'.repeat(64);
  const targets=[{projectId:'fixture',url:'https://fixture.example/'},{projectId:'other',url:'https://other.example/'}];
  const feed={format:'app-health.staging-observations.v1',stageId,seedDigest,family:'seo-audit',finishedAt:now};
  const valid={...targets[0],observedAt:now,pass:5,fail:1,warn:0,reachable:true,failedChecks:['robots.txt'],warningChecks:[]};
  const invalid={...valid,...targets[1],pass:1001};
  assert.deepEqual(qualifyCollectedSeoRows(feed,[valid,invalid],{stageId,seedDigest,targets:{'seo-audit':targets}},now),[valid]);
});
