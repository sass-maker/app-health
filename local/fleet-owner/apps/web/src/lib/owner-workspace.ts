export class OwnerWorkspaceConflict extends Error {}
export type OwnerWorkspaceKind = 'scoreboard' | 'app-store';
export type OwnerWorkspace = { revision: number; raw: string | null };

const workspaceMode=()=>typeof document==='undefined'?null:document.querySelector('meta[name="app-health-owner-workspaces"]')?.getAttribute('content');
export const ownerWorkspaceReadOnly=()=>workspaceMode()==='production-read-only';
export const ownerWorkspaceHosted=()=>['production','production-read-only'].includes(workspaceMode()??'');

function path(kind: OwnerWorkspaceKind) {
  return `/api/dashboard/v1/owner-workspaces/${kind}`;
}

export async function readOwnerWorkspace(kind: OwnerWorkspaceKind): Promise<OwnerWorkspace> {
  const response = await fetch(path(kind), { cache: 'no-store', credentials: 'same-origin' });
  if (!response.ok) throw new Error('Private cloud workspace is unavailable.');
  const value = await response.json();
  if (!Number.isSafeInteger(value?.revision) || value.revision < 0
    || (value.revision === 0 ? value.raw !== null : typeof value.raw !== 'string')) {
    throw new Error('Private cloud workspace returned an invalid document.');
  }
  return value;
}

export async function writeOwnerWorkspace(kind: OwnerWorkspaceKind, raw: string, expectedRevision: number): Promise<number> {
  if(ownerWorkspaceReadOnly())throw new Error('Production preview is read-only until activation.');
  const response = await fetch(path(kind), { method: 'PUT', credentials: 'same-origin', cache: 'no-store',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision, raw }) });
  if (response.status === 409) throw new OwnerWorkspaceConflict('Another device or tab saved changes. Export your unsaved changes, reload and reconcile before retrying.');
  if (response.status === 413) throw new Error('The cloud workspace exceeds its 16 MiB limit. Export your changes before retrying.');
  if (!response.ok) throw new Error('Private cloud save is unavailable. Export a backup before reloading.');
  const value = await response.json();
  if (!Number.isSafeInteger(value?.revision) || value.revision !== expectedRevision + 1) throw new Error('Private cloud save receipt is invalid.');
  return value.revision;
}
