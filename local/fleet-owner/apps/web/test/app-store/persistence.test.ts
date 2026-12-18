import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyWorkspace,
  collectionDue,
  claimProjectCollection,
  captureRecovery,
  appendCapturedObservation,
  reconcileProjectEdit,
  reconcileHostedImportConsent,
  sameProjectCollection,
  backupText,
  readBackup,
  appleSearchUrl,
  removeProject,
  importSummary,
  type Workspace,
  type ListingDraft,
  type Project,
  type App,
} from '../../src/features/app-store/domain.ts';
import {
  commitWorkspace,
  persistDraft,
  replaceDraft,
  DraftConflictError,
  SaveError,
  withDraftGuard,
} from '../../src/features/app-store/persistence.ts';
import { ConflictError, StoredDataError, CloudWorkspaceUnavailable, WorkspaceStore, type SavedWorkspace } from '../../src/features/app-store/storage.ts';
const now = '2026-10-25T10:00:00.000Z';
const app: App = {
  id: '1',
  name: 'One',
  developer: 'Dev',
  url: 'https://apps.apple.com/us/app/one/id1',
  description: 'Text',
  genre: 'Productivity',
  rating: null,
  ratings: null,
  price: 'Free',
  version: '1',
};
const project: Project = {
  id: 'p',
  name: 'One',
  app,
  platform: 'ios',
  countries: ['us'],
  keywords: ['one'],
  limit: 200,
  cadenceHours: 0,
  autoRefresh: false,
  createdAt: now,
  updatedAt: now,
};
const key = { term: 'one', country: 'us', platform: 'ios' as const, limit: 200 };
const draft: ListingDraft = {
  id: 'draft',
  projectId: 'p',
  locale: 'en-US',
  name: 'Original',
  subtitle: 'Sub',
  keywords: 'one',
  description: 'Text',
  updatedAt: now,
};
const base = (): Workspace => ({ ...emptyWorkspace(), projects: [project], drafts: [draft] });
test('revision conflict re-reads and reapplies pure capture update without losing other-tab drafts', async () => {
  let current = { revision: 2, data: { ...base(), drafts: [{ ...draft, name: 'Other tab' }] } };
  let calls = 0;
  const observation = {
    id: 'obs',
    key,
    sourceUrl: appleSearchUrl(key),
    fetchedAt: now,
    apps: [app],
  };
  const result = await commitWorkspace(
    {
      read: async () => current,
      write: async (data, revision) => {
        calls++;
        if (revision !== current.revision) throw new ConflictError();
        current = { revision: revision + 1, data };
        return current;
      },
    },
    { revision: 1, data: base() },
    (data) => ({
      ...data,
      observations: [...data.observations, observation],
      attempts: [
        ...data.attempts,
        {
          id: 'success',
          projectId: 'p',
          key,
          at: now,
          status: 'success',
          cache: 'miss',
          observationId: 'obs',
        },
      ],
    }),
  );
  assert.equal(calls, 2);
  assert.equal(result.data.drafts[0].name, 'Other tab');
  assert.equal(result.data.observations[0].id, 'obs');
  assert.equal(result.data.attempts[0].status, 'success');
});
test('storage retries are bounded and provide valid capture recovery without provider failure records', async () => {
  let calls = 0;
  const observation = {
    id: 'obs',
    key,
    sourceUrl: appleSearchUrl(key),
    fetchedAt: now,
    apps: [app],
  };
  await assert.rejects(
    () =>
      commitWorkspace(
        {
          read: async () => ({ revision: calls, data: base() }),
          write: async () => {
            calls++;
            throw new ConflictError('busy');
          },
        },
        { revision: 0, data: base() },
        (data) => ({ ...data, observations: [observation] }),
      ),
    (e) =>
      e instanceof SaveError &&
      e.recovery.observations[0].id === 'obs' &&
      e.recovery.attempts.length === 0,
  );
  assert.equal(calls, 3);
});
test('failed draft commit leaves base unchanged; refreshed retry and subsequent edits save', async () => {
  let current = base();
  let marker = draft;
  let reject = true;
  const change = async (update: (data: Workspace) => Workspace) => {
    const next = update(current);
    if (reject) throw new Error('Disk full');
    current = next;
  };
  const next = { ...draft, name: 'Mine', updatedAt: '2026-10-25T10:01:00.000Z' };
  await assert.rejects(async () => {
    marker = await persistDraft(change, next, marker,project);
  });
  assert.equal(marker.updatedAt, draft.updatedAt);
  assert.equal(current.drafts[0].name, 'Original');
  reject = false;
  marker = await persistDraft(change, next, marker,project);
  marker = await persistDraft(
    change,
    { ...next, name: 'Edited again', updatedAt: '2026-10-25T10:02:00.000Z' },
    marker,project,
  );
  assert.equal(current.drafts[0].name, 'Edited again');
  assert.equal(marker.updatedAt, '2026-10-25T10:02:00.000Z');
});
test('true draft conflict exposes saved text and supports explicit keep-mine or load-saved recovery', async () => {
  const other = { ...draft, name: 'Theirs', updatedAt: '2026-10-25T10:01:00.000Z' };
  let current = { ...base(), drafts: [other] };
  const change = async (update: (data: Workspace) => Workspace) => {
    current = update(current);
  };
  const mine = { ...draft, name: 'Mine', updatedAt: '2026-10-25T10:02:00.000Z' };
  await assert.rejects(
    () => persistDraft(change, mine, draft,project),
    (e) => e instanceof DraftConflictError && e.latest?.name === 'Theirs',
  );
  await persistDraft(change, mine, other,project);
  assert.equal(current.drafts[0].name, 'Mine');
});
test('navigation, restore and backup actions wait for successful draft flush and stay blocked on failure', async () => {
  let moved = false;
  let finish: (ok: boolean) => void = () => {};
  const guard = () =>
    new Promise<boolean>((resolve) => {
      finish = resolve;
    });
  const action = withDraftGuard(guard, () => {
    moved = true;
  });
  assert.equal(moved, false);
  finish(false);
  assert.equal(await action, false);
  assert.equal(moved, false);
  assert.equal(
    await withDraftGuard(
      async () => true,
      () => {
        moved = true;
      },
    ),
    true,
  );
  assert.equal(moved, true);
});
test('invalid stored records retain a raw exportable recovery payload', () => {
  const raw = { revision: 3, data: { version: 99, privateNote: 'Keep this local text' } };
  const error = new StoredDataError(new Error('Unknown version'), raw);
  assert.equal(JSON.parse(JSON.stringify(error.raw)).data.privateNote, 'Keep this local text');
});
test('project deletion cleans its drafts/attempts but preserves captures referenced elsewhere', () => {
  const second = { ...project, id: 'q' };
  const shared = { id: 'shared', key, sourceUrl: appleSearchUrl(key), fetchedAt: now, apps: [app] };
  const only = { ...shared, id: 'only' };
  const attempt = (id: string, projectId: string, observationId: string) => ({
    id,
    projectId,
    key,
    at: now,
    status: 'success' as const,
    cache: 'miss' as const,
    observationId,
  });
  const w = {
    ...base(),
    projects: [project, second],
    observations: [shared, only],
    attempts: [
      attempt('p-shared', 'p', 'shared'),
      attempt('p-only', 'p', 'only'),
      attempt('q-shared', 'q', 'shared'),
    ],
  };
  const removed = removeProject(w, 'p');
  assert.deepEqual(
    removed.projects.map((p) => p.id),
    ['q'],
  );
  assert.equal(removed.drafts.length, 0);
  assert.deepEqual(
    removed.observations.map((o) => o.id),
    ['shared'],
  );
  assert.equal(removed.attempts.length, 1);
  assert.equal(w.observations.length, 2);
});
test('merge preview discloses retention trimming without silently trimming project/draft limits', () => {
  const incoming = { ...base(), projects: [{ ...project, id: 'q' }], drafts: [] };
  const preview = importSummary(base(), incoming, 'merge');
  assert.equal(preview.workspace.projects.length, 2);
  assert.equal(preview.trimmedCaptures, 0);
  assert.throws(
    () =>
      importSummary(
        {
          ...emptyWorkspace(),
          projects: Array.from({ length: 20 }, (_, i) => ({ ...project, id: `p${i}` })),
        },
        incoming,
        'merge',
      ),
    /at most 20/,
  );
});


test('production workspace hydrates without browser storage, saves with CAS and retains conflict recovery', async t => {
  let remote = { revision: 1, raw: JSON.stringify(base()) };
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/dashboard/v1/owner-workspaces/app-store');
    if (init?.method !== 'PUT') return Response.json(remote);
    writes++;
    const request = JSON.parse(String(init.body));
    if (request.expectedRevision !== remote.revision) return Response.json({ error: 'conflict' }, { status: 409 });
    remote = { revision: remote.revision + 1, raw: request.raw };
    return Response.json({ revision: remote.revision });
  });
  const first = new WorkspaceStore(null, true);
  const second = new WorkspaceStore(null, true);
  try {
    const initial = await first.read();
    const stale = await second.read();
    assert.equal(initial.data.drafts[0].name, 'Original');
    const updated = await first.write({ ...initial.data, drafts: [{ ...draft, name: 'Cloud save' }] }, initial.revision);
    assert.equal(updated.revision, 2);
    assert.equal((await second.read()).data.drafts[0].name, 'Cloud save');
    await assert.rejects(commitWorkspace(second, stale, data => ({...data, drafts:[{...draft, name:'Unsaved device'}]})),
      (error: unknown) => error instanceof SaveError && error.recovery.drafts[0].name === 'Unsaved device');
    assert.equal(writes, 2);
    assert.equal(JSON.parse(remote.raw).drafts[0].name, 'Cloud save');
  } finally {
    first.close();
    second.close();
  }
});


test('empty production workspace exposes browser migration without claiming a cloud save, and outages export valid recovery', async t=>{
  const client=new WorkspaceStore(null,true);
  const local={revision:3,data:base()};
  const stub=client as unknown as {readLocal:(key?:string)=>Promise<typeof local>};
  stub.readLocal=async key=>key==='cloud-current'?{revision:0,data:emptyWorkspace()}:local;
  let unavailable=false;
  t.mock.method(globalThis,'fetch',async()=>unavailable?Response.json({}, {status:503}):Response.json({revision:0,raw:null}));
  try{
    const initial=await client.read();assert.equal(initial.revision,0);assert.equal(initial.cloudPending,true);
    assert.equal(initial.data.drafts[0].name,'Original');
    assert.equal((await client.recoveryVersions(emptyWorkspace())).length,1);
    unavailable=true;
    await assert.rejects(client.read(),(error:unknown)=>error instanceof CloudWorkspaceUnavailable&&error.recovery?.drafts[0].name==='Original');
    unavailable=false;
    stub.readLocal=async()=>{throw new StoredDataError('unsupported',{revision:3,data:{version:99}});};
    const invalid=await client.read();assert.equal(invalid.invalidBrowser,true);assert.equal(invalid.revision,0);
    assert.ok((await client.recoveryVersions()).some(copy=>JSON.stringify(copy.raw).includes('99')));
  }finally{client.close();}
});


test('destructive local actions do not replay a changed revision',async()=>{
  let attempts=0;const initial={revision:1,data:base()};
  await assert.rejects(commitWorkspace({read:async()=>({revision:2,data:base()}),write:async()=>{attempts++;throw new ConflictError('newer draft');}},initial,()=>emptyWorkspace(),{retryConflicts:false}),SaveError);
  assert.equal(attempts,1);
});
test('newer evidence and changed cadence prevent unnecessary automatic refresh',()=>{
  const data=base(),current={...project,cadenceHours:24,autoRefresh:true};
  const fetchedAt='2026-10-25T10:00:00.000Z';
  const withCapture={...data,projects:[current],observations:[{id:'obs',key,sourceUrl:appleSearchUrl(key),fetchedAt,apps:[app]}],
    attempts:[{id:'attempt',projectId:current.id,key,at:fetchedAt,status:'success' as const,observationId:'obs',cache:'miss' as const}]};
  assert.equal(collectionDue(data,current,Date.parse(fetchedAt)),true);
  assert.equal(collectionDue(withCapture,current,Date.parse(fetchedAt)+3600000),false);
  assert.equal(collectionDue(withCapture,{...current,cadenceHours:0},Date.parse(fetchedAt)+100*3600000),false);
});


test('a completed capture has an importable recovery after concurrent project deletion',()=>{
  const observation={id:'obs',key,sourceUrl:appleSearchUrl(key),fetchedAt:now,apps:[app]};
  const attempt={id:'attempt',projectId:project.id,key,at:now,status:'success' as const,observationId:'obs',cache:'miss' as const};
  const recovered=captureRecovery(emptyWorkspace(),project,observation,attempt);
  const imported=readBackup(backupText(recovered));assert.equal(imported.projects[0].id,project.id);assert.equal(imported.attempts[0].projectId,project.id);assert.equal(imported.observations[0].id,observation.id);
});


test('a delayed cloud read returns the newest validated cached App Store revision',async t=>{
  const records=new Map<string,unknown>();
  const db={close(){},transaction(){const tx:any={error:null};tx.objectStore=()=>({get(key:string){const req:any={};queueMicrotask(()=>{req.result=records.get(key);req.onsuccess?.();queueMicrotask(()=>tx.oncomplete?.());});return req;},put(value:unknown,key:string){records.set(key,value);return {};}});return tx;}};
  const store=new WorkspaceStore(db as unknown as IDBDatabase,true);
  const previous=base(),latest={...base(),drafts:[{...draft,name:'newer'}]};let release!:(response:Response)=>void;let calls=0;
  const delayed=new Promise<Response>(resolve=>{release=resolve;});
  t.mock.method(globalThis,'fetch',async()=>++calls===1?delayed:Response.json({revision:2,raw:JSON.stringify(latest)}));
  try{
    const pending=store.read();while(calls===0)await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal((await store.read()).revision,2);
    release(Response.json({revision:1,raw:JSON.stringify(previous)}));
    assert.equal((await pending).data.drafts[0].name,'newer');
  }finally{store.close();}
});

test('invalid original App Store copy remains recoverable while explicit cloud initialization succeeds',async t=>{
  const store=new WorkspaceStore(null,true);
  const invalid={revision:7,data:{version:99}};
  (store as unknown as {readLocal:(key?:string)=>Promise<SavedWorkspace>}).readLocal=async key=>{if(key==='current')throw new StoredDataError('invalid',invalid);return {revision:0,data:emptyWorkspace()};};
  let writes=0;t.mock.method(globalThis,'fetch',async(_url,init)=>{if(init?.method==='PUT'){writes++;return Response.json({revision:1});}return Response.json({revision:0,raw:null});});
  try{
    const opened=await store.read();assert.equal(opened.invalidBrowser,true);assert.equal(opened.revision,0);
    await assert.rejects(store.write(base(),0),StoredDataError);assert.equal(writes,0);
    assert.equal((await store.write(base(),0,true)).revision,1);assert.equal(writes,1);
    assert.ok((await store.recoveryVersions()).some(copy=>JSON.stringify(copy.raw)===JSON.stringify(invalid)));
  }finally{store.close();}
});


test('an incompatible higher-revision browser cache survives a delayed valid App Store read',async t=>{
  const invalid={revision:3,data:{version:99}},records=new Map<string,unknown>([['cloud-current',invalid]]);
  const db={close(){},transaction(){const tx:any={error:null};tx.objectStore=()=>({get(key:string){const req:any={};queueMicrotask(()=>{req.result=records.get(key);req.onsuccess?.();queueMicrotask(()=>tx.oncomplete?.());});return req;},put(value:unknown,key:string){records.set(key,value);return {};}});return tx;}};
  const store=new WorkspaceStore(db as unknown as IDBDatabase,true);let revision=2;
  t.mock.method(globalThis,'fetch',async()=>Response.json({revision,raw:JSON.stringify(base())}));
  try{
    assert.equal((await store.read()).revision,2);assert.deepEqual(records.get('cloud-current'),invalid);
    assert.ok((await store.recoveryVersions()).some(copy=>JSON.stringify(copy.raw)===JSON.stringify(invalid)));
    revision=4;assert.equal((await store.read()).revision,4);
    assert.ok((await store.recoveryVersions()).some(copy=>JSON.stringify(copy.raw)===JSON.stringify(invalid)));
  }finally{store.close();}
});

test('portable backup consent cannot reactivate a current opt-out or a newly imported project',()=>{
  const enabled={...project,cadenceHours:24,hostedAutoRefresh:true},disabled={...enabled,hostedAutoRefresh:false};
  const current={...base(),projects:[disabled]},incoming={...base(),projects:[enabled,{...enabled,id:'new'}]};
  const restored=importSummary(current,incoming,'replace',true).workspace;
  assert.equal(restored.projects[0].hostedAutoRefresh,false);
  assert.equal(restored.projects[1].hostedAutoRefresh,undefined);
  assert.equal(reconcileHostedImportConsent(emptyWorkspace(),incoming).projects[0].hostedAutoRefresh,undefined);
});

test('cloud-rebased project removal preserves concurrent keyword/storefront additions and opt-out',()=>{
  const before={...project,keywords:['a','b'],countries:['us','gb'],cadenceHours:24,hostedAutoRefresh:true};
  const latest={...before,keywords:['a','c'],countries:['us','de']};
  const updated=reconcileProjectEdit(latest,before,{keywords:['b'],countries:['gb'],hostedAutoRefresh:false});
  assert.deepEqual(updated.keywords,['c']);assert.deepEqual(updated.countries,['de']);
  assert.equal(updated.hostedAutoRefresh,false);assert.equal(sameProjectCollection(before,latest),false);
  assert.throws(()=>reconcileProjectEdit({...latest,limit:50},before,{limit:100}));
  assert.throws(()=>reconcileProjectEdit({...latest,hostedAutoRefresh:false},before,{hostedAutoRefresh:true}));
});

test('manual capture publication rejects conflicting or pruned evidence and preserves an exact separate recovery',()=>{
  const observation={id:'obs',key,sourceUrl:appleSearchUrl(key),fetchedAt:now,apps:[app]};
  const attempt={id:'saved',projectId:project.id,key,at:now,status:'success' as const,cache:'hit' as const,observationId:observation.id};
  const conflicting={...base(),observations:[{...observation,apps:[]}]};
  assert.throws(()=>appendCapturedObservation(conflicting,project,observation,attempt),/conflicts/);
  assert.throws(()=>captureRecovery(conflicting,project,observation,attempt),/conflicts/);
  const filled={...base(),observations:Array.from({length:120},(_,i)=>({...observation,id:'other-'+i,fetchedAt:'2026-10-26T10:00:00.000Z'}))};
  assert.throws(()=>appendCapturedObservation(filled,project,observation,attempt),/retained workspace/);
  const recovery=captureRecovery(emptyWorkspace(),project,observation,attempt);
  assert.equal(recovery.observations[0].apps[0].id,app.id);assert.equal(recovery.attempts[0].id,'saved');
});

test('rebased draft conflicts propagate the latest workspace and deletion requires explicit restoration',async()=>{
  const initial={revision:1,data:base()},latest={revision:2,data:{...base(),drafts:[]}};
  const mine={...draft,name:'Mine',updatedAt:'2026-10-25T10:02:00.000Z'};
  let visible=initial,writes=0;
  const io={read:async()=>latest,write:async(data:Workspace,revision:number)=>{writes++;if(revision===1)throw new ConflictError();return {revision:3,data};}};
  await assert.rejects(commitWorkspace(io,initial,data=>replaceDraft(data,mine,draft,project),{onRebase:value=>{visible=value;}}),
    error=>error instanceof DraftConflictError&&error.latest===null);
  assert.equal(visible.revision,2);assert.equal(writes,1);assert.deepEqual(visible.data.drafts,[]);
  const restored=await commitWorkspace(io,visible,data=>replaceDraft(data,mine,undefined,project));
  assert.equal(restored.data.drafts[0].name,'Mine');
});

test('backup merge round trips explicit consent and restoration cannot resume a paused project',()=>{
  for(const enabled of [true,false]){
    const configured={...project,cadenceHours:24,hostedAutoRefresh:enabled};
    const current=readBackup(backupText({...base(),projects:[configured]}));
    assert.deepEqual(importSummary(current,readBackup(backupText(current)),'merge',true).workspace,current);
  }
  const incoming={...base(),projects:[{...project,cadenceHours:24,hostedAutoRefresh:true}]};
  for(const paused of [{...incoming.projects[0],cadenceHours:0},{...incoming.projects[0],keywords:[]},{...incoming.projects[0],countries:[]}]){
    const restored=importSummary({...base(),projects:[paused]},incoming,'replace',true).workspace;
    assert.equal(restored.projects[0].hostedAutoRefresh,false);
  }
});

test('listing rebases compare complete draft contents and original project identity',()=>{
  const mine={...draft,name:'Mine'};
  assert.throws(()=>replaceDraft({...base(),drafts:[{...draft,description:'Imported change at the same timestamp'}]},mine,draft,project),error=>error instanceof DraftConflictError);
  const replacement={...project,app:{...project.app,id:'2'}};
  assert.throws(()=>replaceDraft({...base(),projects:[replacement]},mine,draft,project),/replaced/);
  assert.throws(()=>reconcileProjectEdit(replacement,project,{keywords:['new']}),/replaced/);
});

test('local automatic claim rechecks original identity, current opt-in, cadence and due time on conflict replay',async()=>{
  const scheduled={...project,cadenceHours:24,autoRefresh:true};
  const initial={revision:1,data:{...base(),projects:[scheduled]}},latest={revision:2,data:{...base(),projects:[{...scheduled,autoRefresh:false}]}};
  let writes=0;
  const io={read:async()=>latest,write:async()=>{writes++;throw new ConflictError();}};
  await assert.rejects(commitWorkspace(io,initial,data=>claimProjectCollection(data,scheduled,true)),/no longer due or enabled/);
  assert.equal(writes,1);
  for(const changed of [{...scheduled,cadenceHours:0},{...scheduled,lastRunAt:now},{...scheduled,app:{...scheduled.app,id:'2'}}]){
    assert.throws(()=>claimProjectCollection({...base(),projects:[changed]},scheduled,true,Date.parse(now)));
  }
});

test('local project edit replay rejects a same-ID replacement before writing again',async()=>{
  const replacement={...project,app:{...project.app,id:'2'},keywords:['other']};
  const initial={revision:1,data:base()},latest={revision:2,data:{...base(),projects:[replacement]}};
  let writes=0;
  const io={read:async()=>latest,write:async()=>{writes++;throw new ConflictError();}};
  await assert.rejects(commitWorkspace(io,initial,data=>({...data,projects:data.projects.map(current=>current.id===project.id?reconcileProjectEdit(current,project,{keywords:['mine']}):current)})),/replaced/);
  assert.equal(writes,1);assert.deepEqual(latest.data.projects[0].keywords,['other']);
});
