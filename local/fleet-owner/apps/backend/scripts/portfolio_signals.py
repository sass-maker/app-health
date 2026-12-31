"""Read only owner-scoped, bounded aggregates. No cross-product identity joins."""

from datetime import timedelta
import json


def collect(remote, owner, end, active):
    if not isinstance(owner, str) or not owner.isascii() or not owner.isprintable() or " " in owner or "'" in owner or owner.count("@") != 1:
        raise ValueError("missing owner")
    owner = owner.lower()
    day = str(end - timedelta(days=1))
    start = str(end - timedelta(days=30))
    week = str(end - timedelta(days=7))
    prior = str(end - timedelta(days=14))
    scope = f"""WITH owned AS (
        SELECT w.id FROM workspaces w JOIN user u ON u.id=w.owner_id
        WHERE u.emailVerified=1 AND lower(u.email)='{owner}'),
    current AS MATERIALIZED (
        SELECT c.workspace_id,c.app_id,c.catalog_id,e.id environment_id,lower(e.name) surface
        FROM current_workspace_catalog c JOIN owned ON owned.id=c.workspace_id
        JOIN environments e ON e.app_id=c.app_id JOIN apps a ON a.id=c.app_id
        WHERE (SELECT count(*) FROM owned)=1 AND a.archived_at IS NULL
        AND c.lifecycle IN ('primary','active') AND lower(e.name) IN ('production','mcp')
        LIMIT 201)"""

    def read(sql):
        return remote("control", scope + sql)["results"]

    rows = read(f"""
        SELECT c.catalog_id,c.surface,
          (SELECT count(*) FROM payment_connections p
             WHERE p.workspace_id=c.workspace_id AND p.app_id=c.app_id
             AND p.environment_id=c.environment_id AND p.mode='live' AND p.status='active') providers,
          d.total
        FROM current c LEFT JOIN daily_product_actions d ON d.workspace_id=c.workspace_id
        AND d.catalog_id=c.catalog_id AND d.app_id=c.app_id AND d.day='{day}'
        AND c.surface='production' AND c.catalog_id!='free-ai'""")
    result = {}
    seen = set()
    for row in rows:
        key = row["catalog_id"]
        pair = (key, row["surface"])
        if key not in active or pair in seen or len(rows) > 200:
            raise ValueError("ambiguous workspace")
        seen.add(pair)
        entry = result.setdefault(key, {})
        if row["surface"] == "mcp":
            entry["mcp_environment"] = 1
            continue
        entry["live_connections"] = row["providers"]
        if row["total"] is not None:
            entry["daily_actions"] = row["total"]
    if set(result) != set(active) or any("live_connections" not in r for r in result.values()):
        raise ValueError("incomplete catalog")

    # Retained rows only. No inference about human identity, bot status or full coverage.
    visitors = read(f"""
      SELECT c.catalog_id,
        (SELECT json_object('browsers',count(*),'repeat_browsers',sum(days>1),
            'previous_browsers',sum(previous),'latest_browsers',sum(latest),
            'retained_browsers',sum(previous AND latest),'scanned',sum(days))
          FROM (SELECT visitor_hash,count(*) days,
                  max(india_day>='{prior}' AND india_day<'{week}') previous,
                  max(india_day>='{week}') latest
                FROM (SELECT visitor_hash,india_day FROM browser_visitor_days v
                      WHERE v.workspace_id=c.workspace_id AND v.app_id=c.app_id
                      AND v.environment_id=c.environment_id AND v.india_day>='{start}'
                      AND v.india_day<'{end}' LIMIT 60001)
                GROUP BY visitor_hash)) AS reach
        FROM current c WHERE surface='production'""")
    for row in visitors:
        reach = json.loads(row["reach"])
        if 0 < (reach.pop("scanned") or 0) <= 60000:
            result[row["catalog_id"]].update(reach)
    # Each environment gets a separate index range and limit, in one statement.
    # Only the capped surface becomes unavailable if route volume spikes.
    endpoints = read(f"""
      SELECT c.catalog_id, c.surface,
        (SELECT json_object('requests',sum(request_count),'errors',sum(error_count),
                          'sampled',max(upstream_sampled),'scanned',count(*))
         FROM (SELECT r.request_count,r.error_count,r.upstream_sampled
               FROM endpoint_rollups r
               WHERE r.app_id=c.app_id AND r.environment_id=c.environment_id
               AND r.resolution_ms=60000
               AND r.bucket_start>=unixepoch('{day} 00:00:00','-330 minutes')*1000
               AND r.bucket_start<unixepoch('{end} 00:00:00','-330 minutes')*1000
               LIMIT 4001)) AS summary
      FROM current c""")
    for row in endpoints:
        summary = json.loads(row["summary"])
        if summary["scanned"] > 4000 or summary["sampled"] != 0:
            continue
        prefix = "mcp" if row["surface"] == "mcp" else "api"
        for metric in ("requests", "errors"):
            result[row["catalog_id"]][prefix + "_" + metric] = summary[metric]
    return result
