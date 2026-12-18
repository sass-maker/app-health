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
  type ScoreWorkspace,
} from './scoreboard';
import { readWorkspaceStore, writeWorkspaceStore } from './scoreboard-storage';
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
  const [pendingRevision,setPendingRevision]=useState<number|undefined>();
  const displayedRevision=useRef<number|undefined>(undefined);
  const markSaved=(value:boolean)=>{savedRef.current=value;setSaved(value);};
  const [pending, setPending] = useState<ScoreWorkspace | null>(null);
  const [pendingBackup, setPendingBackup] = useState(false);
  const [pendingUsage, setPendingUsage] = useState<ReturnType<
    typeof parsePortfolioUsageBundle
  > | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!saved) return protectUnsavedWorkspace(window);
  }, [saved]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const stored = await readWorkspaceStore(storageKey);
        if (cancelled) return;
        if (!stored.available) {
          markSaved(false);
          setError(
            ownerWorkspaceHosted() ? 'Private cloud workspace is unavailable. A cached copy may be older; export it before retrying.' :
            'History storage is unavailable. A readable legacy copy may be older; export this tab before closing and retry storage.'
          );
        }
        displayedRevision.current=stored.revision;
        setCloudPending(stored.cloudPending===true);
        setRecoveries(stored.recoveries??[]);
        displayedRevision.current=stored.revision;
        setCloudPending(stored.cloudPending===true);
        setRecoveries(stored.recoveries??[]);
        if (stored.raw) setWorkspace(parseWorkspace(stored.raw));
      } catch (e) {
        if (!cancelled)
          setError(`Saved workspace was preserved but could not be opened: ${errorText(e)}`);
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [storageKey]);

  useEffect(() => {
    const refresh = async () => {
      if (!savedRef.current) {
        setError('Another tab changed this workspace. Export this tab before reloading.');
        return;
      }
      const before=generation.current;
      try {
        const stored = await readWorkspaceStore(storageKey);
        if(before!==generation.current||!savedRef.current)return;
        if (!stored.available) {
          markSaved(false);
          throw new Error(
            'History storage is unavailable. Current tab data was preserved; export it before reloading.'
          );
        }
        if (stored.raw) setWorkspace(parseWorkspace(stored.raw));
      } catch (e) {
        setError(errorText(e));
      }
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

  async function persist(next: ScoreWorkspace, revision?: number) {
    generation.current++;
    setError('');
    try {
      if (!savedRef.current)
        throw new Error('Export this unsaved tab before reloading to recover history storage.');
      await writeWorkspaceStore(storageKey, next, revision);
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
    expectedPreviewRevision?:number
  ) {
    const update = async () => {
      generation.current++;
      try {
        const stored = savedRef.current
          ? await readWorkspaceStore(storageKey)
          : { raw: null, available: true, revision: undefined };
        if (!stored.available) {
          markSaved(false);
          throw new Error(
            'History storage is unavailable. Current tab data was preserved; export it before retrying.'
          );
        }
        if(expectedPreviewRevision!==undefined&&stored.revision!==expectedPreviewRevision)throw new Error('The cloud workspace changed since preview. Cancel and preview again before replacing history.');
        const { raw } = stored;
        let current = workspace;
        if (raw) {
          try {
            current = parseWorkspace(raw);
          } catch (e) {
            if (!replaceInvalid) throw e;
          }
        }
        const next = fn(current);
        if (new Blob([JSON.stringify(next, null, 2)]).size > MAX_WORKSPACE_BYTES)
          throw new Error(
            'This update would exceed the 64 MB backup limit. Export your history before starting a new workspace.'
          );
        return await persist(next, stored.revision);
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
  async function readImport(file: File | undefined) {
    if (!file) return;
    try {
      if (file.size > MAX_WORKSPACE_BYTES) throw new Error('Import is too large (maximum 64 MB).');
      const text = await file.text();
      const parsed: unknown = JSON.parse(text);
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        'kind' in parsed &&
        parsed.kind === 'portfolio-usage'
      ) {
        const usage = parsePortfolioUsageBundle(text);
        const { raw } = await readWorkspaceStore(storageKey);
        const current = raw ? parseWorkspace(raw) : workspace;
        if (!current) throw new Error('Import a review before importing usage data.');
        const preview = mergePortfolioUsage(current, usage);
        setPendingUsage(usage);
        setPendingUsageMatch(preview.matched);
        setPendingUsageUnmatched(preview.unmatched);
        setPendingUsageOlder(preview.skippedOlder);
        if (input.current) input.current.value = '';
        return;
      }
      const incoming = parseWorkspace(text);
      setPendingBackup('snapshot' in JSON.parse(text));
      const stored=await readWorkspaceStore(storageKey);
      if(!stored.available)throw new Error('Cloud workspace unavailable; preserve the backup and retry.');
      const {raw}=stored;
      if(ownerWorkspaceHosted()&&stored.revision!==displayedRevision.current&&raw){
        if(!savedRef.current)throw new Error('Export unsaved changes before previewing this backup.');
        generation.current++;setWorkspace(parseWorkspace(raw));displayedRevision.current=stored.revision;
      }
      setPendingRevision(stored.revision);
      if (workspace || raw) setPending(incoming);
      else await updateWorkspace((current) => importSnapshot(current, incoming));
    } catch (e) {
      setError(`Import rejected; existing data was preserved. ${errorText(e)}`);
    }
    if (input.current) input.current.value = '';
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
        <Button onClick={()=>void updateWorkspace(()=>workspace,false,0)}>Save browser copy to private cloud</Button>
      </section>}
      {recoveries.length>0&&<section className="mb-4 space-y-2 rounded-lg border p-3">
        <p>Separate browser recovery copies are available. Download them before reconciling with the saved workspace.</p>
        {recoveries.map((raw,index)=><Button key={index} variant="outline" onClick={()=>{
          try{saveFile(`scoreboard-browser-recovery-${index+1}.json`,parseWorkspace(raw));}catch{const url=URL.createObjectURL(new Blob([raw],{type:'application/json'}));const link=document.createElement('a');link.href=url;link.download=`scoreboard-raw-recovery-${index+1}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
        }}>Download browser recovery {index+1}</Button>)}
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
            replacing the workspace replaces current progress; export it first if needed.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => {
                void updateWorkspace((current)=>(pendingBackup?pending:importSnapshot(current,pending)),true,pendingRevision).then(ok=>{if(ok)setPending(null);});
              }}
            >
              {pendingBackup ? 'Restore backup' : 'Import and keep history'}
            </Button>
            {!pendingBackup && (
              <Button
                variant="outline"
                onClick={() => {
                  void updateWorkspace(()=>pending,true,pendingRevision).then(ok=>{if(ok)setPending(null);});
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
                  });
                  setPending(null);
                }}
              >
                Add to score history only
              </Button>
            )}
            <Button variant="outline" onClick={() => setPending(null)}>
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
                });
                setPendingUsage(null);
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
