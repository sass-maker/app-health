'use client';

import { NativeInput } from '@saas-maker/ui/components/native-controls';
import { useEffect, useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { bindReadinessNavigation, protectUnsavedWorkspace, navigateWithinReadiness } from './navigation-state';
import { Button } from '@saas-maker/ui/components/button';
import { Badge } from '@saas-maker/ui/components/badge';
import { PageHeader } from './page-header';
import { ScoreboardWorkbench } from './scoreboard-workbench';
import { ReadinessFramework } from './readiness-framework-view';
import { frameworkRoute } from './readiness-framework';
import { LocalLink, useSearchParams } from './navigation';
import {
  importSnapshot,
  addAssessmentHistory,
  mergePortfolioUsage,
  MAX_WORKSPACE_BYTES,
  parsePortfolioUsageBundle,
  parseWorkspace,
  parseCloudWorkspace,
  restoreWorkspace,
  type ScoreWorkspace,
} from './scoreboard';
import { readWorkspaceStore, writeWorkspaceStore, type ScoreboardStored } from './scoreboard-storage';
import { ownerWorkspaceHosted } from '../../lib/owner-workspace';

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : 'The workspace could not be updated.';

function saveFile(name: string, data: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ProductScoreboard() {
  const historical = frameworkRoute(useSearchParams()).historical;
  useEffect(() => bindReadinessNavigation(document, window), []);
  const storageKey = 'sitehealth.scoreboard.v1:owner';
  const [workspace, setWorkspace] = useState<ScoreWorkspace | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(true);
  const savedRef=useRef(true);
  const generation=useRef(0);
  const [cloudPending,setCloudPending]=useState(false);
  const [recoveries,setRecoveries]=useState<string[]>([]);
  const displayedRevision=useRef<number|undefined>(undefined);
  const markSaved=(value:boolean)=>{savedRef.current=value;setSaved(value);};
  const [preview,setPreview]=useState<{document:ScoreWorkspace;backup:boolean;revision?:number}|null>(null);
  const pending=preview?.document??null,pendingBackup=preview?.backup??false,pendingRevision=preview?.revision;
  const clearPreview=()=>setPreview(null);
  const readSequence=useRef(0),importSequence=useRef(0);
  const [pendingUsage, setPendingUsage] = useState<ReturnType<
    typeof parsePortfolioUsageBundle
  > | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!saved) return protectUnsavedWorkspace(window);
  }, [saved]);

  function applyStored(stored:ScoreboardStored){
    if(stored.revision!==undefined&&displayedRevision.current!==undefined&&stored.revision<displayedRevision.current)return;
    displayedRevision.current=stored.revision;
    setCloudPending(stored.cloudPending===true);
    setRecoveries(stored.recoveries??[]);
    if(stored.invalidRaw){
      setWorkspace(null);setError('The saved cloud document has unsupported fields. Download its original recovery and explicitly restore a validated backup.');return;
    }
    if(stored.raw){
      try{setWorkspace(ownerWorkspaceHosted()&&(stored.revision??0)>0?parseCloudWorkspace(stored.raw,true):parseWorkspace(stored.raw));}
      catch(error){setRecoveries([...new Set([...(stored.recoveries??[]),stored.raw])]);setError(`Saved data was preserved: ${errorText(error)}`);}
    }else setWorkspace(null);
  }

  useEffect(()=>{
    let cancelled=false;
    const request=++readSequence.current,before=generation.current;
    void(async()=>{
      try{
        const stored=await readWorkspaceStore(storageKey);
        if(cancelled||request!==readSequence.current||before!==generation.current)return;
        if(!stored.available){markSaved(false);setError(ownerWorkspaceHosted()?'Private cloud unavailable. Export the cached copy before retrying.':'History storage unavailable. Export this temporary workspace before closing.');}
        applyStored(stored);
      }catch(error){if(!cancelled)setError(errorText(error));}
      finally{if(!cancelled)setLoaded(true);}
    })();
    return()=>{cancelled=true;};
  },[storageKey]);

  useEffect(()=>{
    const refresh=async()=>{
      if(!savedRef.current){setError('Another tab changed this workspace. Export this tab before reloading.');return;}
      const request=++readSequence.current,before=generation.current;
      try{
        const stored=await readWorkspaceStore(storageKey);
        if(request!==readSequence.current||before!==generation.current||!savedRef.current)return;
        if(!stored.available){markSaved(false);setError('Workspace storage unavailable. Export the current tab before reloading.');return;}
        applyStored(stored);
      }catch(error){if(request===readSequence.current&&before===generation.current&&savedRef.current)setError(errorText(error));}
    };
    const receive = (event: StorageEvent) => {
      if (event.key === `${storageKey}:changed`) void refresh();
      else if (event.key === storageKey && event.newValue)
        setError(
          'An older tab changed its legacy copy. Export that tab and import its backup here to reconcile it; score history was preserved.'
        );
    };
    const channel =
      typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('sitehealth-scoreboard');
    if (channel)
      channel.onmessage = (event) => {
        if (event.data === storageKey) void refresh();
      };
    window.addEventListener('storage', receive);
    return () => {
      window.removeEventListener('storage', receive);
      channel?.close();
    };
  }, [storageKey, saved]);

  async function persist(next: ScoreWorkspace, revision?: number,allowMigration=false) {
    generation.current++;
    setError('');
    try {
      if(!savedRef.current&&!ownerWorkspaceHosted()){setWorkspace(next);setError('Temporary changes are only in this tab. Export a backup before closing.');return true;}
      if (!savedRef.current) throw new Error('Export this unsaved tab before reloading to recover history storage.');
      await writeWorkspaceStore(storageKey,next,revision,allowMigration);
      markSaved(true);
      displayedRevision.current=revision===undefined?undefined:revision+1;
      setCloudPending(false);
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel('sitehealth-scoreboard');
        channel.postMessage(storageKey);
        channel.close();
      }
    } catch (e) {
      markSaved(false);
      setError(`Changes are only in this tab. Export a backup now: ${errorText(e)}`);
    }
    generation.current++;
    setWorkspace(next);
    return savedRef.current;
  }
  async function updateWorkspace(
    fn: (current: ScoreWorkspace | null) => ScoreWorkspace,
    replaceInvalid = false,
    expectedPreviewRevision?:number,
    allowMigration=false
  ) {
    const update = async () => {
      generation.current++;
      try {
        const hosted=ownerWorkspaceHosted();
        if(hosted&&!savedRef.current)throw new Error('Export unsaved changes and reload before another cloud save.');
        const stored:ScoreboardStored=savedRef.current?await readWorkspaceStore(storageKey):{raw:null,available:false};
        if(hosted&&!stored.available){markSaved(false);throw new Error('Private cloud unavailable. Export the current workspace before retrying.');}
        if(stored.cloudPending&&!allowMigration)throw new Error('Explicitly save the existing browser copy to private cloud before making changes.');
        const expected=expectedPreviewRevision??(hosted?displayedRevision.current:undefined);
        if(expected!==undefined&&stored.revision!==expected)throw new Error('The workspace changed since it was displayed or previewed. Reload and preview again before saving.');
        if(!stored.available)markSaved(false);
        const {raw}=stored;
        let current=stored.invalidRaw?null:workspace;
        if(raw){try{current=hosted&&(stored.revision??0)>0?parseCloudWorkspace(raw,true):parseWorkspace(raw);}
          catch(error){if(!replaceInvalid)throw error;current=null;}}
        if(stored.invalidRaw&&!replaceInvalid)throw new Error('Restore a validated backup to replace the incompatible cloud document.');
        const next = fn(current);
        if (new Blob([JSON.stringify(next, null, 2)]).size > MAX_WORKSPACE_BYTES)
          throw new Error(
            'This update would exceed the 64 MB backup limit. Export your history before starting a new workspace.'
          );
        if(hosted)parseCloudWorkspace(JSON.stringify(next),true);
        return await persist(next,stored.revision,allowMigration);
      } catch (e) {
        setError(errorText(e));
        return false;
      }
    };
    if (navigator.locks) return navigator.locks.request(storageKey, update);
    return update();
  }
  function change(fn: (current: ScoreWorkspace) => ScoreWorkspace) {
    void updateWorkspace((current) => {
      if (!current) throw new Error('Import a review first.');
      return fn(current);
    });
  }
  async function readImport(file:File|undefined){
    if(!file)return;
    const selection=++importSequence.current;
    try{
      if(file.size>MAX_WORKSPACE_BYTES)throw new Error('Import is too large (maximum 64 MB).');
      const text=await file.text(),parsed:unknown=JSON.parse(text),hosted=ownerWorkspaceHosted();
      const stored=await readWorkspaceStore(storageKey);
      if(selection!==importSequence.current)return;
      if(hosted&&!stored.available)throw new Error('Private cloud unavailable. Preserve the backup and retry.');
      if(hosted&&stored.cloudPending)throw new Error('Explicitly save the existing browser copy before importing another document.');
      if(hosted&&!savedRef.current)throw new Error('Export unsaved changes before previewing this backup.');
      if(parsed&&typeof parsed==='object'&&'kind' in parsed&&parsed.kind==='portfolio-usage'){
        const usage=parsePortfolioUsageBundle(text),current=stored.raw?parseWorkspace(stored.raw):workspace;
        if(!current)throw new Error('Import a review before importing usage data.');
        const summary=mergePortfolioUsage(current,usage);
        clearPreview();setPendingUsage(usage);setPendingUsageMatch(summary.matched);setPendingUsageUnmatched(summary.unmatched);setPendingUsageOlder(summary.skippedOlder);return;
      }
      const incoming=hosted?parseCloudWorkspace(text):parseWorkspace(text);
      if(selection!==importSequence.current)return;
      if(hosted&&stored.revision!==displayedRevision.current){generation.current++;applyStored(stored);}
      if(workspace||stored.raw||stored.invalidRaw||(stored.revision??0)>0){
        setPendingUsage(null);setPreview({document:incoming,backup:!!parsed&&typeof parsed==='object'&&'snapshot' in parsed,revision:stored.revision});
      }else await updateWorkspace(current=>importSnapshot(current,incoming),true,stored.revision);
    }catch(error){if(selection===importSequence.current)setError(`Import rejected; existing data was preserved. ${errorText(error)}`);}
    finally{if(selection===importSequence.current&&input.current)input.current.value='';}
  }

  const [pendingUsageMatch, setPendingUsageMatch] = useState(0);
  const [pendingUsageUnmatched, setPendingUsageUnmatched] = useState(0);
  const [pendingUsageOlder, setPendingUsageOlder] = useState(0);

  return (
    <div data-clarity-mask="true">
      <NativeInput
        ref={input}
        type="file"
        accept=".json,application/json"
        className="sr-only"
        aria-label="Import private review or usage data"
        onChange={(e) => void readImport(e.target.files?.[0])}
      />
      {error && (
        <p
          role="alert"
          className="mb-4 rounded-md border border-amber-500/50 bg-amber-500/5 p-3 text-sm"
        >
          {error}
        </p>
      )}
      {cloudPending&&workspace&&<section className="mb-4 space-y-2 rounded-lg border p-3" role="status">
        <p>This browser copy has not yet been uploaded to the private cloud workspace.</p>
        <Button onClick={()=>void updateWorkspace(()=>workspace,false,0,true)}>Save browser copy to private cloud</Button>
      </section>}
      {recoveries.length>0&&<section className="mb-4 space-y-2 rounded-lg border p-3">
        <p>Separate browser recovery copies are available. Download them before reconciling with the saved workspace.</p>
        {recoveries.map((raw,index)=><Button key={index} variant="outline" onClick={()=>{const url=URL.createObjectURL(new Blob([raw],{type:'application/json'}));const link=document.createElement('a');link.href=url;link.download=`scoreboard-browser-recovery-${index+1}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}}>Download browser recovery {index+1}</Button>)}
      </section>}
      {pending && (
        <section
          className="mb-5 space-y-3 rounded-lg border border-primary/50 p-4"
          aria-label="Review import"
        >
          <h2 className="font-semibold">Import {pending.snapshot.label}?</h2>
          <p className="text-sm text-muted-foreground">
            {pending.snapshot.projects.length} assessed products · {pending.snapshot.levers.length}{' '}
            recommendations. A baseline update keeps score history and matching progress. “Add to
            score history only” retains the current scores and lever progress. Restoring a backup or
            replacing the workspace can replace progress, assessments, history, usage and owner reports. An older backup without usage preserves current usage on Restore backup. {ownerWorkspaceHosted()?'Confirmed replacements apply across devices.':''} Export the current workspace first if needed.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => {
                void updateWorkspace((current)=>(pendingBackup?restoreWorkspace(current,pending):importSnapshot(current,pending)),true,pendingRevision).then(ok=>{if(ok)clearPreview();});
              }}
            >
              {pendingBackup ? 'Restore backup' : 'Import and keep history'}
            </Button>
            {!pendingBackup && (
              <Button
                variant="outline"
                onClick={() => {
                  void updateWorkspace(()=>pending,true,pendingRevision).then(ok=>{if(ok)clearPreview();});
                }}
              >
                Replace workspace
              </Button>
            )}
            {workspace && (
              <Button
                variant="outline"
                onClick={() => {
                  void updateWorkspace((current) => {
                    if (!current) throw new Error('Import a current review first.');
                    return addAssessmentHistory(current, pending);
                  },false,pendingRevision).then(ok=>{if(ok)clearPreview();});
                }}
              >
                Add to score history only
              </Button>
            )}
            <Button variant="outline" onClick={() => clearPreview()}>
              Cancel
            </Button>
          </div>
        </section>
      )}
      {pendingUsage && (
        <section
          className="mb-5 space-y-3 rounded-lg border border-primary/50 p-4"
          aria-label="Review usage import"
        >
          <h2 className="font-semibold">Import 30-day usage data?</h2>
          <p className="text-sm text-muted-foreground">
            {pendingUsageMatch} products match this review · {pendingUsageUnmatched} unmatched
            records and {pendingUsageOlder} older provider reports will be skipped. This updates
            usage only; scores, assessments, lever progress and history stay unchanged. Existing owner reports {ownerWorkspaceHosted()?'remain in the private cloud workspace.':'stay on this device.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => {
                void updateWorkspace((current) => {
                  if (!current) throw new Error('Import a review first.');
                  return mergePortfolioUsage(current, pendingUsage).workspace;
                }).then(ok=>{if(ok)setPendingUsage(null);});
              }}
            >
              Import usage
            </Button>
            <Button variant="outline" onClick={() => setPendingUsage(null)}>
              Cancel
            </Button>
          </div>
        </section>
      )}
      {!loaded ? (
        <p role="status">Opening your saved scoreboard…</p>
      ) : !historical ? (
        <ReadinessFramework onImport={() => { navigateWithinReadiness('/readiness?page=legacy&mode=history', window); input.current?.click(); }} onExport={workspace ? () => saveFile(`sitehealth-scoreboard-${new Date().toISOString().slice(0, 10)}.json`, workspace) : undefined} />
      ) : workspace ? (
        <>
        <section className="mb-6 rounded-lg border border-border bg-muted/50 p-4 text-sm leading-6" aria-label="Historical assessment notice">
          <strong>Previous six-category assessments</strong>
          <p className="mt-1 text-muted-foreground">These scores, evidence and lever history retain their original structure. They have not been converted into the new two-category framework.</p>
          <Button variant="ghost" asChild><LocalLink href="/readiness">Current framework →</LocalLink></Button>
        </section>
        <ScoreboardWorkbench
          workspace={workspace}
          onChange={change}
          onImport={() => input.current?.click()}
          onExport={() =>
            saveFile(
              `sitehealth-scoreboard-${new Date().toISOString().slice(0, 10)}.json`,
              workspace
            )
          }
          saved={saved}
          hosted={ownerWorkspaceHosted()}
          cloudPending={cloudPending}
        />
        </>
      ) : (
        <div className="space-y-6">
          <PageHeader
            title="Previous assessments"
            description="Earlier scores and evidence retain their original assessment structure."
          />
          <section className="rounded-lg border border-border bg-card p-6 sm:p-10">
            <Badge variant="outline">Private owner workspace</Badge>
            <h2 className="mt-4 text-2xl font-semibold">
              Bring the review. Pick the next useful change.
            </h2>
            <p className="mt-3 max-w-2xl text-muted-foreground">
              Import an earlier review to compare its original scores, inspect the evidence and pick
              the next lever. Your progress and outcomes stay with the review on this device.
            </p>
            <Button className="mt-6" onClick={() => input.current?.click()}>
              <Upload />
              Import review or usage
            </Button>
            <p className="mt-4 text-xs text-muted-foreground">
              {ownerWorkspaceHosted()?'Imported reviews sync to the private owner cloud workspace. Export a backup for recovery.':'Review data stays in this browser. Export a backup to move devices or preserve your work.'}
            </p>
          </section>
        </div>
      )}
    </div>
  );
}
