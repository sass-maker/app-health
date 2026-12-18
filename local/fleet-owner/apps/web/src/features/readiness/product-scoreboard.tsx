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
import { readWorkspaceStore, writeWorkspaceStore, workspacePin, localPinMatches, type WorkspacePin, type ScoreboardStored } from './scoreboard-storage';
import { ownerWorkspaceHosted,ownerWorkspaceReadOnly } from '../../lib/owner-workspace';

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
  const displayedWorkspace=useRef<ScoreWorkspace|null>(null),workspaceRevision=useRef(0);
  const displayWorkspace=(next:ScoreWorkspace|null)=>{displayedWorkspace.current=next;workspaceRevision.current++;setWorkspace(next);};
  const pinFor=(stored:ScoreboardStored)=>workspacePin(stored,!ownerWorkspaceHosted()&&!stored.available?workspaceRevision.current:undefined);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(true);
  const savedRef=useRef(true);
  const generation=useRef(0);
  const [cloudPending,setCloudPending]=useState(false);
  const [recoveries,setRecoveries]=useState<string[]>([]);
  const displayedRevision=useRef<number|undefined>(undefined);
  const markSaved=(value:boolean)=>{savedRef.current=value;setSaved(value);};
  const [preview,setPreview]=useState<{document:ScoreWorkspace;backup:boolean;pin:WorkspacePin;invalid:boolean;browserRecoveryOnly:boolean}|null>(null);
  const pending=preview?.document??null,pendingBackup=preview?.backup??false;
  const clearPreview=()=>setPreview(null);
  const readSequence=useRef(0),importSequence=useRef(0);
  const [usagePreview,setUsagePreview]=useState<{bundle:ReturnType<typeof parsePortfolioUsageBundle>;matched:number;unmatched:number;older:number;pin:WorkspacePin}|null>(null);
  const pendingUsage=usagePreview?.bundle??null,pendingUsageMatch=usagePreview?.matched??0,pendingUsageUnmatched=usagePreview?.unmatched??0,pendingUsageOlder=usagePreview?.older??0;
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!saved) return protectUnsavedWorkspace(window);
  }, [saved]);

  function applyStored(stored:ScoreboardStored){
    if(stored.revision!==undefined&&displayedRevision.current!==undefined&&stored.revision<displayedRevision.current)return;
    displayedRevision.current=stored.revision;
    setCloudPending(stored.cloudPending===true);
    setRecoveries(stored.recoveries??[]);
    if(stored.invalidRaw!==undefined){
      displayWorkspace(null);setError(stored.browserRecoveryOnly?'The preserved browser copy is incompatible. Download its raw recovery and explicitly initialize the empty cloud from a validated backup.':'The saved cloud document has unsupported fields. Download its original recovery and explicitly restore a validated backup.');return;
    }
    if(stored.raw!==null){
      try{displayWorkspace(ownerWorkspaceHosted()&&(stored.revision??0)>0?parseCloudWorkspace(stored.raw,true):parseWorkspace(stored.raw));}
      catch(error){setRecoveries([...new Set([...(stored.recoveries??[]),stored.raw])]);setError(`Saved data was preserved: ${errorText(error)}`);}
    }else displayWorkspace(null);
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

  async function persist(next:ScoreWorkspace,stored:ScoreboardStored,allowMigration=false){
    const revision=stored.revision;
    generation.current++;
    setError('');
    try {
      if(!savedRef.current&&!ownerWorkspaceHosted()){displayWorkspace(next);setError('Temporary changes are only in this tab. Export a backup before closing.');return true;}
      if (!savedRef.current) throw new Error('Export this unsaved tab before reloading to recover history storage.');
      await writeWorkspaceStore(storageKey,next,revision,allowMigration,stored.localRevision);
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
    displayWorkspace(next);
    return savedRef.current;
  }
  async function updateWorkspace(fn:(current:ScoreWorkspace|null)=>ScoreWorkspace,
    options:{replaceInvalid?:boolean;pin?:WorkspacePin;allowMigration?:boolean}={}){
    const update = async () => {
      generation.current++;
      try {
        const hosted=ownerWorkspaceHosted();
        if(ownerWorkspaceReadOnly())throw new Error('Production preview is read-only until activation.');
        if(hosted&&!savedRef.current)throw new Error('Export unsaved changes and reload before another cloud save.');
        const stored:ScoreboardStored=savedRef.current?await readWorkspaceStore(storageKey):{raw:null,available:false};
        if(hosted&&!stored.available){markSaved(false);throw new Error('Private cloud unavailable. Export the current workspace before retrying.');}
        if((stored.cloudPending||stored.browserRecoveryOnly)&&!options.allowMigration)throw new Error('Explicitly save the existing browser copy to private cloud before making changes.');
        const expected=options.pin?.revision??(hosted?displayedRevision.current:undefined);
        const pin=options.pin;
        const localConflict=!hosted&&pin&&!localPinMatches(pin,stored,workspaceRevision.current);
        if(hosted&&expected!==undefined&&stored.revision!==expected||localConflict)throw new Error('The workspace changed since preview. Reload and preview again before saving.');
        if(!stored.available)markSaved(false);
        const raw=!hosted&&!stored.available?null:stored.raw;
        let current=stored.invalidRaw!==undefined?null:displayedWorkspace.current;
        if(raw!==null){try{current=hosted&&(stored.revision??0)>0?parseCloudWorkspace(raw,true):parseWorkspace(raw);}
          catch(error){if(!options.replaceInvalid)throw error;current=null;}}
        if(stored.invalidRaw!==undefined&&!options.replaceInvalid)throw new Error('Restore a validated backup to replace the incompatible cloud document.');
        const next = fn(current);
        if (new Blob([JSON.stringify(next, null, 2)]).size > MAX_WORKSPACE_BYTES)
          throw new Error(
            'This update would exceed the 64 MB backup limit. Export your history before starting a new workspace.'
          );
        if(hosted)parseCloudWorkspace(JSON.stringify(next),true);
        return await persist(next,stored,options.allowMigration);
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
      if(ownerWorkspaceReadOnly())throw new Error('Production preview is read-only until activation.');
      if(file.size>MAX_WORKSPACE_BYTES)throw new Error('Import is too large (maximum 64 MB).');
      const text=await file.text(),parsed:unknown=JSON.parse(text),hosted=ownerWorkspaceHosted();
      let stored=await readWorkspaceStore(storageKey);
      if(selection!==importSequence.current)return;
      if(!hosted&&(!stored.available||!savedRef.current)){
        markSaved(false);stored={raw:null,available:false};
      }
      if(hosted&&!stored.available)throw new Error('Private cloud unavailable. Preserve the backup and retry.');
      if(hosted&&stored.cloudPending)throw new Error('Explicitly save the existing browser copy before importing another document.');
      if(hosted&&!savedRef.current)throw new Error('Export unsaved changes before previewing this backup.');
      if(parsed&&typeof parsed==='object'&&'kind' in parsed&&parsed.kind==='portfolio-usage'){
        if(stored.invalidRaw!==undefined)throw new Error('Restore a validated current workspace before importing usage.');
        const usage=parsePortfolioUsageBundle(text),current=stored.raw!==null?parseWorkspace(stored.raw):displayedWorkspace.current;
        if(!current)throw new Error('Import a review before importing usage data.');
        const summary=mergePortfolioUsage(current,usage);
        clearPreview();setUsagePreview({bundle:usage,matched:summary.matched,unmatched:summary.unmatched,older:summary.skippedOlder,pin:pinFor(stored)});return;
      }
      const incoming=hosted?parseCloudWorkspace(text):parseWorkspace(text);
      if(selection!==importSequence.current)return;
      if(hosted&&stored.revision!==displayedRevision.current){generation.current++;applyStored(stored);}
      if(displayedWorkspace.current||stored.raw!==null||stored.invalidRaw!==undefined||(stored.revision??0)>0){
        let invalid=stored.invalidRaw!==undefined;
        if(stored.raw!==null){try{parseWorkspace(stored.raw);}catch{invalid=true;}}
        setUsagePreview(null);setPreview({document:incoming,backup:!!parsed&&typeof parsed==='object'&&'snapshot' in parsed,pin:pinFor(stored),invalid,browserRecoveryOnly:stored.browserRecoveryOnly===true});
      }else await updateWorkspace(current=>importSnapshot(current,incoming),{pin:pinFor(stored)});
    }catch(error){if(selection===importSequence.current)setError(`Import rejected; existing data was preserved. ${errorText(error)}`);}
    finally{if(selection===importSequence.current&&input.current)input.current.value='';}
  }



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
      {ownerWorkspaceReadOnly()&&<p role="status" className="mb-4 rounded-lg border p-3 text-sm">Production preview · read-only. Saved data and exports are available; editing becomes available after activation.</p>}
      {cloudPending&&workspace&&!ownerWorkspaceReadOnly()&&<section className="mb-4 space-y-2 rounded-lg border p-3" role="status">
        <p>This browser copy has not yet been uploaded to the private cloud workspace.</p>
        <Button onClick={()=>void updateWorkspace(()=>workspace,{pin:{revision:0,raw:null},allowMigration:true})}>Save browser copy to private cloud</Button>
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
            {!preview?.invalid&&<Button onClick={()=>void updateWorkspace(current=>pendingBackup?restoreWorkspace(current,pending):importSnapshot(current,pending),{pin:preview?.pin}).then(ok=>{if(ok)clearPreview();})}>
              {pendingBackup?'Restore backup':'Import and keep history'}
            </Button>}
            {(!pendingBackup||preview?.invalid)&&<Button variant="outline" onClick={()=>void updateWorkspace(()=>pending,{replaceInvalid:true,pin:preview?.pin,allowMigration:preview?.browserRecoveryOnly}).then(ok=>{if(ok)clearPreview();})}>
              {preview?.invalid?'Replace incompatible workspace with this backup':'Replace workspace'}
            </Button>}
            {workspace&&!preview?.invalid&&<Button variant="outline" onClick={()=>void updateWorkspace(current=>{
              if(!current)throw new Error('Import a current review first.');return addAssessmentHistory(current,pending);
            },{pin:preview?.pin}).then(ok=>{if(ok)clearPreview();})}>Add to score history only</Button>}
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
                },{pin:usagePreview?.pin}).then(ok=>{if(ok)setUsagePreview(null);});
              }}
            >
              Import usage
            </Button>
            <Button variant="outline" onClick={() => setUsagePreview(null)}>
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
          readOnly={ownerWorkspaceReadOnly()}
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
            <Button className="mt-6" disabled={ownerWorkspaceReadOnly()} onClick={() => input.current?.click()}>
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
