import { expect, it, vi } from 'vitest';
import { analysisDatabase } from './analysis-sqlite.js';
import { auditAccess, expireAudit } from '../src/access-audit.js';
import { handleWorkspaceAccess } from '../src/workspace-routes.js';

const owner = {
  id: 'user',
  label: 'Name',
  workspaceId: 'ws',
  authKind: 'account',
  workspaceRole: 'owner',
} as const;
const request = new Request('https://example.test/v1/workspace/audit');
it('isolates history by workspace and role and keeps inputs out of evidence', async () => {
  const { db, sqlite } = analysisDatabase();
  try {
    const prepare = vi.spyOn(db, 'prepare');
    await auditAccess(
      db,
      owner,
      'account',
      new Request('https://example.test/v1/workspace/members/private?name=private', {
        method: 'DELETE',
      }),
      403,
    );
    expect(prepare).toHaveBeenCalledTimes(1);
    for (const other of [
      { ...owner, workspaceRole: 'viewer' as const },
      { ...owner, authKind: 'api-token' as const },
    ])
      expect((await handleWorkspaceAccess(request, db, other))?.status).toBe(403);
    const history = await (await handleWorkspaceAccess(request, db, owner))!.json();
    expect(history).toMatchObject({
      events: [{ outcome: 'denied', operation: 'DELETE members' }],
      more: false,
    });
    expect(JSON.stringify(history)).not.toMatch(/private|Name|user/);
    expect(
      await (await handleWorkspaceAccess(request, db, {
        ...owner,
        workspaceId: 'elsewhere',
      }))!.json(),
    ).toEqual({ events: [], more: false });
    expect(() => sqlite.exec("UPDATE workspace_access_audit SET outcome='allowed'")).toThrow();
    expect(() => sqlite.exec('DELETE FROM workspace_access_audit')).toThrow();
    sqlite.exec(
      "INSERT INTO workspace_access_audit(workspace_id,occurred_at,channel,actor,authority,operation,outcome) VALUES('ws',1,'api','ref','read','sites','allowed')",
    );
    expect((await expireAudit(db)).meta.changes).toBe(1);
  } finally {
    sqlite.close();
  }
});
it('captures role transitions without storing user identifiers', () => {
  const { sqlite } = analysisDatabase();
  try {
    sqlite.exec(`INSERT INTO workspace_members VALUES ('ws','user','viewer',1);
 UPDATE workspace_members SET role='editor';
 DELETE FROM workspace_members;`);
    expect(
      sqlite
        .prepare('SELECT previous_state,next_state FROM workspace_access_audit ORDER BY sequence')
        .all(),
    ).toEqual([
      { previous_state: null, next_state: 'viewer' },
      { previous_state: 'viewer', next_state: 'editor' },
      { previous_state: 'editor', next_state: null },
    ]);
  } finally {
    sqlite.close();
  }
});
