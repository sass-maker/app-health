import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('three bounded, owner-scoped reads preserve UTC offsets, zeros and request surfaces', () => {
  const test = spawnSync('python3', ['-IB', '-c', `
import datetime, sqlite3, runpy
collect = runpy.run_path('scripts/portfolio_signals.py')['collect']
db = sqlite3.connect(':memory:')
db.row_factory = sqlite3.Row
db.executescript("""
create table user(id,email,emailVerified);
create table workspaces(id,owner_id);
create table apps(id,archived_at);
create table current_workspace_catalog(workspace_id,app_id,catalog_id,lifecycle);
create table environments(app_id,id,name);
create table daily_product_actions(workspace_id,app_id,catalog_id,day,total);
create table payment_connections(workspace_id,app_id,environment_id,mode,status);
create table browser_visitor_days(workspace_id,app_id,environment_id,india_day,visitor_hash);
create table endpoint_rollups(app_id,environment_id,resolution_ms,bucket_start,request_count,error_count,upstream_sampled);
insert into user values (1,'test@example.org',1),(2,'other@example.org',1);
insert into workspaces values (1,1),(2,2);
insert into apps values ('a',NULL),('b',NULL);
insert into current_workspace_catalog values (1,'a','one','active'),(2,'b','other','active');
insert into environments values ('a',1,'production'),('a',2,'mcp'),('b',3,'production');
insert into daily_product_actions values (1,'a','one','2026-12-31',0);
insert into browser_visitor_days values (1,'a',1,'2026-12-31','x'),(1,'a',1,'2026-12-21','x'),(1,'a',1,'2027-01-01','y');
insert into endpoint_rollups values ('a',2,60000,1798655400000,3,1,0),('a',2,3600000,1798655400000,3,1,0),('a',2,60000,1798741800000,6,0,0);
""")
calls=[]
def remote(name,sql):
    calls.append(sql)
    return dict(results=[dict(row) for row in db.execute(sql)])
result=collect(remote,'Test@Example.org',datetime.date(2027,1,1),{'one'})
assert len(calls)==3 and 'LIMIT 60001' in calls[1] and 'LIMIT 10001' in calls[2]
assert result=={'one':dict(live_connections=0,daily_actions=0,browsers=1,repeat_browsers=1,previous_browsers=1,latest_browsers=1,retained_browsers=1,mcp_environment=1,mcp_requests=3,mcp_errors=1)}, result
db.execute("insert into endpoint_rollups values ('a',1,60000,1798655400000,7,2,0)")
db.execute("update endpoint_rollups set upstream_sampled=1 where environment_id=2")
row=collect(remote,'test@example.org',datetime.date(2027,1,1),{'one'})['one']
assert row['api_requests']==7 and row['api_errors']==2 and 'mcp_requests' not in row
def capped(name,sql):
    rows=remote(name,sql)['results']
    for item in rows:
        if 'scanned' in item: item['scanned']=60001 if 'browsers' in item else 10001
    return {'results':rows}
row=collect(capped,'test@example.org',datetime.date(2027,1,1),{'one'})['one']
assert 'browsers' not in row and 'api_requests' not in row
`], {cwd: new URL('../', import.meta.url), encoding:'utf8'});
  assert.equal(test.status, 0, test.stderr);
});

test('CLI --ensure without an installed provider fails closed', () => {
  const result = spawnSync(process.execPath, ['scripts/adoption.mjs', '--ensure', '--report'], {
    cwd: new URL('../', import.meta.url), encoding:'utf8', env:{HOME:'/dev/null'},
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Current local adoption aggregates unavailable/);
  assert.equal(result.stdout, '');
});
