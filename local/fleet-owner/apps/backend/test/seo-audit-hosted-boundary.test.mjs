import test from 'node:test';
import assert from 'node:assert/strict';
import {seoAuditObservation} from '../../../scripts/run-staging-collector.mjs';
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
  const output='  robots.txt         FAIL missing\n  crawler-contract   FAIL reason 1\n  crawler-contract   FAIL reason 2\n  canonical          WARN example\n  7 checks passed, 3 failed, 1 warnings';
  const observation=seoAuditObservation(output,target,'2026-12-18T00:00:00.000Z',()=>({pass:7,fail:3,warn:1,reachable:true}));
  assert.deepEqual(observation.failedChecks,['robots.txt','crawler-contract']);assert.equal(observation.fail,3);assert.deepEqual(observation.warningChecks,['canonical']);
});
