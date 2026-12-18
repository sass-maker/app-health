import { OwnerWorkspaceConflict } from '../../lib/owner-workspace.ts';
import { retain,sameProjectIdentity, type ListingDraft,type Project, type Workspace } from './domain.ts';
import { ConflictError, type SavedWorkspace } from './storage.ts';
export interface WorkspaceIO {
  read(): Promise<SavedWorkspace>;
  write(data: Workspace, revision: number,allowMigration?:boolean): Promise<SavedWorkspace>;
}
export class SaveError extends Error {
  recovery: Workspace;
  constructor(error: unknown, recovery: Workspace) {
    super(
      `Workspace save failed. ${error instanceof Error ? error.message : 'Storage is unavailable.'}`,
    );
    this.recovery = recovery;
  }
}
export async function commitWorkspace(
  io: WorkspaceIO,
  initial: SavedWorkspace,
  update: (data: Workspace) => Workspace,
  options:{retryConflicts?:boolean;allowMigration?:boolean;retryHostedConflicts?:boolean;onRebase?:(latest:SavedWorkspace)=>void}={},
): Promise<SavedWorkspace> {
  let current = initial;
  for (let retry = 0; ; retry++) {
    const next = retain(update(current.data));
    try {
      return await io.write(next,current.revision,options.allowMigration);
    } catch (error) {
      const rebaseHosted=error instanceof OwnerWorkspaceConflict&&options.retryHostedConflicts===true&&initial.revision>0&&!options.allowMigration;
      if (options.retryConflicts!==false&&(error instanceof ConflictError||rebaseHosted) && retry < 2) {
        try {
          const latest=await io.read();
          if(rebaseHosted&&(latest.revision<=current.revision||latest.cloudPending||latest.invalidBrowser))throw error;
          current=latest;
          options.onRebase?.(latest);
        } catch (readError) {
          throw new SaveError(readError, next);
        }
        continue;
      }
      throw new SaveError(error, next);
    }
  }
}
export class DraftConflictError extends Error {
  latest: ListingDraft | null;
  constructor(latest: ListingDraft | null) {
    super(
      latest?'Another tab changed this locale. Choose which text to keep, or export your on-screen draft.':'Another tab removed this locale. Choose whether to restore your on-screen text, or export it.',
    );
    this.latest = latest;
  }
}
const draftFingerprint=(draft:ListingDraft|undefined)=>draft?JSON.stringify([draft.id,draft.projectId,draft.locale,draft.name,draft.subtitle,draft.keywords,draft.description,draft.updatedAt]):null;
export function replaceDraft(
  data: Workspace,
  next: ListingDraft,
  base: ListingDraft | undefined,
  project:Project,
): Workspace {
  const current=data.projects.find(p=>p.id===next.projectId);
  if(!current||!sameProjectIdentity(current,project))throw new Error('This project was deleted or replaced on another device. Export your on-screen draft before leaving.');
  const existing=data.drafts.find(d=>d.projectId===next.projectId&&d.locale===next.locale);
  if(draftFingerprint(existing)!==draftFingerprint(base))throw new DraftConflictError(existing??null);
  return {...data,drafts:[...data.drafts.filter(d=>d.projectId!==next.projectId||d.locale!==next.locale),next]};
}
export async function persistDraft(
  change:(update:(data:Workspace)=>Workspace)=>Promise<void>,
  next:ListingDraft,
  base:ListingDraft|undefined,
  project:Project,
):Promise<ListingDraft>{
  await change(data=>replaceDraft(data,next,base,project));
  return next;
}

export async function withDraftGuard(
  guard: () => Promise<boolean>,
  action: () => void | Promise<void>,
): Promise<boolean> {
  if (!(await guard())) return false;
  await action();
  return true;
}
