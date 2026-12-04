import { readdir, readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import { Miniflare } from 'miniflare';
import { expect, it } from 'vitest';
import { importCatalogProjects } from '../src/catalog-import.js';
import { readMonitoringReport, saveMonitoringPolicy } from '../src/monitoring.js';
import type { D1DatabaseLike, D1PreparedStatement } from '../src/d1-adapter.js';
import { splitMigrationSql } from './migration-sql.js';

it('keeps workspace monitoring reads within budget as probe history repeats across projects', async () => {
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    compatibilityDate: '2026-07-22',
    d1Databases: ['DB'],
    cf: false,
  });
  try {
    const db = await mf.getD1Database('DB');
    const migrations = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await db.batch(splitMigrationSql(sql).map((statement) => db.prepare(statement)));
    }
    await db.batch([
      db.prepare(`INSERT INTO "user" VALUES ('owner','Owner','owner@example.test',1,NULL,1,1)`),
      db.prepare(`INSERT INTO workspaces VALUES ('ws','owner','Workspace',1)`),
    ]);
    const now = Date.UTC(2026, 11, 4, 12);
    const projects = Array.from({ length: 24 }, (_, i) => {
      const id = `project-${String(i).padStart(2, '0')}`;
      return {
        catalog_id: id,
        name: id,
        hostname: null,
        repository: null,
        lifecycle: 'active' as const,
      };
    });
    const imported = await importCatalogProjects(db, 'ws', { schema_version: 1, projects }, now);
    const appId = imported.projects[0]!.app_id;
    const environmentId = await db
      .prepare('SELECT id FROM environments WHERE app_id = ?')
      .bind(appId)
      .first<string>('id');
    if (!environmentId) throw new Error('Missing fixture probe environment');
    await saveMonitoringPolicy(
      db,
      'ws',
      {
        schema_version: 1,
        projects: projects.map(({ catalog_id, name }) => ({
          catalog_id,
          name,
          scope: 'public',
          reason: null,
          journeys: ['home'],
        })),
      },
      now,
    );
    await db
      .prepare(
        `WITH RECURSIVE history(sample) AS (
      VALUES(0) UNION ALL SELECT sample+1 FROM history WHERE sample<95
    )
    INSERT INTO log_events(log_id,app_id,environment_id,timestamp,event,level,source,props)
    SELECT catalog_id||'-'||sample, ?, ?, ?-sample*30000, 'probe.result','info','server',
      json_object('project',catalog_id,'journey','home','location','edge','interval_seconds',300,
        'status',CASE WHEN sample=0 THEN 'degraded' ELSE 'healthy' END)
    FROM workspace_monitoring_projects CROSS JOIN history WHERE workspace_id='ws'`,
      )
      .bind(appId, environmentId, now)
      .run();
    await db.prepare('ANALYZE').run();

    // Count the actual D1 reads for every query the production report executes.
    let rowsRead = 0;
    const native = new WeakMap<D1PreparedStatement, ReturnType<typeof db.prepare>>();
    function count<T extends { meta: { rows_read: number } }>(result: T): T {
      rowsRead += result.meta.rows_read;
      return result;
    }
    function track(statement: ReturnType<typeof db.prepare>): D1PreparedStatement {
      const handle: D1PreparedStatement = {
        bind: (...values) => track(statement.bind(...values)),
        all: async <T>() => count(await statement.all<T>()),
        first: async <T>() => (await handle.all<T>()).results[0] ?? null,
        run: async () => count(await statement.run<Record<string, unknown>>()),
      };
      native.set(handle, statement);
      return handle;
    }
    const measured: D1DatabaseLike = {
      prepare: (sql) => track(db.prepare(sql)),
      batch: async (handles) =>
        (await db.batch<Record<string, unknown>>(handles.map((handle) => native.get(handle)!))).map(
          count,
        ),
    };
    const report = await readMonitoringReport(measured, 'ws', now, undefined, {
      appId,
      environmentId,
    });
    expect(
      report.projects.map((project) => ({
        id: project.catalog_id,
        observations: project.checks[0]?.observations.map(({ health, last_seen_at, location }) => [
          health,
          last_seen_at,
          location,
        ]),
      })),
    ).toEqual(
      projects.map((project) => ({
        id: project.catalog_id,
        observations: [['degraded', now, 'edge']],
      })),
    );
    expect(rowsRead).toBeGreaterThan(0);
    // 2,304 heartbeats over 24 projects measured ~13k rows. Repeating the history
    // scan for each project exceeded 117k on this same fixture. Allow planner headroom.
    expect(rowsRead).toBeLessThan(30_000);
  } finally {
    await mf.dispose();
  }
});
