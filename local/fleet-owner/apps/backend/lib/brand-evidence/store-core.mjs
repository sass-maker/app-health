import { createHash, randomUUID } from 'node:crypto';
import { interruptionRecord } from './interruption-record.mjs';

export const CHANNELS = Object.freeze(['api-model', 'consumer-assistant']);
export const OBSERVATION_STATUSES = Object.freeze(['completed', 'unavailable', 'error']);
export const FINDING_STATUSES = Object.freeze(['new', 'reviewed', 'dismissed', 'resolved']);
export const ACTION_STATUSES = Object.freeze(['open', 'completed']);
export const SCHEDULES = Object.freeze(['daily', 'weekly']);

const LIST_LIMITS = Object.freeze({ aliases: 10, competitors: 20, keywords: 20, topics: 10, communities: 5 });

export class BrandEvidenceError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'BrandEvidenceError';
    this.statusCode = statusCode;
  }
}

export function observationFingerprint({ projectId, channel, provider, model, promptText, observedAt, status, answerText }) {
  return createHash('sha256')
    .update([projectId, channel, provider, model, promptText, observedAt, status, answerText ?? ''].join('\u0000'))
    .digest('hex');
}

export function normalizeTimestamp(value, label = 'timestamp') {
  if (typeof value !== 'string' || !value.trim()) throw new BrandEvidenceError(`${label} is required`);
  const trimmed = value.trim();
  // D1 `datetime('now')` stores UTC as `YYYY-MM-DD HH:MM:SS` without a zone.
  const candidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const parsed = Date.parse(candidate);
  if (!Number.isFinite(parsed)) throw new BrandEvidenceError(`${label} must be a timestamp`);
  return new Date(parsed).toISOString();
}

function text(value, label, { max = 500, required = false } = {}) {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    if (required) throw new BrandEvidenceError(`${label} is required`);
    return null;
  }
  if (typeof value !== 'string') throw new BrandEvidenceError(`${label} must be text`);
  return value.trim().slice(0, max);
}

function stringList(value, label, max) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BrandEvidenceError(`${label} must be a list`);
  return [...new Set(value.map((item) => text(item, label, { max: 200 })).filter(Boolean))].slice(0, max);
}

function competitorList(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BrandEvidenceError('competitors must be a list');
  return value
    .map((item) => (typeof item === 'string' ? { name: item } : item))
    .map((item) => ({
      name: text(item?.name, 'competitor name', { max: 120, required: true }),
      ...(item?.url ? { url: text(item.url, 'competitor url', { max: 300 }) } : {}),
    }))
    .slice(0, LIST_LIMITS.competitors);
}

// Provider settings never hold a credential. A custom endpoint keeps only its
// URL and model; the key is resolved at run time from the owner's environment.
export function normalizeProviderSettings(value = { mode: 'free-ai' }) {
  const mode = value?.mode ?? 'free-ai';
  for (const key of Object.keys(value ?? {})) {
    if (/key|token|secret|password|authorization/i.test(key) && key !== 'keyPresentAtSource') {
      throw new BrandEvidenceError('provider settings must not contain credentials');
    }
  }
  if (mode === 'free-ai') return { mode };
  if (mode !== 'custom-endpoint') throw new BrandEvidenceError('provider mode must be free-ai or custom-endpoint');
  const endpointUrl = text(value.endpointUrl, 'endpointUrl', { max: 300, required: true });
  let parsed;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new BrandEvidenceError('endpointUrl must be a URL');
  }
  if (parsed.protocol !== 'https:') throw new BrandEvidenceError('endpointUrl must use https');
  if (parsed.username || parsed.password) throw new BrandEvidenceError('endpointUrl must not contain credentials');
  return {
    mode,
    endpointUrl: parsed.href,
    model: text(value.model, 'model', { max: 120, required: true }),
    ...(value.keyPresentAtSource ? { keyPresentAtSource: true } : {}),
  };
}

function parseJson(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function boolOrNull(value) {
  return value === null || value === undefined ? null : Boolean(value);
}

function profileRow(row) {
  if (!row) return null;
  return {
    projectId: row.project_id,
    brandName: row.brand_name,
    aliases: parseJson(row.aliases_json, []),
    brandUrl: row.brand_url,
    competitors: parseJson(row.competitors_json, []),
    keywords: parseJson(row.keywords_json, []),
    targetCustomer: row.target_customer,
    topics: parseJson(row.topics_json, []),
    communities: parseJson(row.communities_json, []),
    schedule: row.schedule,
    provider: parseJson(row.provider_json, { mode: 'free-ai' }),
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function observationRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    checkId: row.check_id,
    channel: row.channel,
    provider: row.provider,
    model: row.model,
    promptId: row.prompt_id,
    promptText: row.prompt_text,
    status: row.status,
    errorMessage: row.error_message,
    answerText: row.answer_text,
    citations: parseJson(row.citations_json, []),
    brandMentioned: boolOrNull(row.brand_mentioned),
    brandPosition: row.brand_position,
    brandSentiment: row.brand_sentiment,
    competitors: parseJson(row.competitors_json, []),
    brandCited: boolOrNull(row.brand_cited),
    latencyMs: row.latency_ms,
    observedAt: row.observed_at,
    source: row.source,
  };
}

function checkRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    channel: row.channel,
    trigger: row.trigger,
    status: row.status,
    sourceStatus: row.source_status,
    attempted: row.attempted,
    completed: row.completed,
    failed: row.failed,
    mentionRate: row.mention_rate,
    summary: row.summary,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    source: row.source,
  };
}

function findingRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    source: row.source,
    sourceName: row.source_name,
    title: row.title,
    content: row.content,
    url: row.url,
    author: row.author,
    publishedAt: row.published_at,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    engagementScore: row.engagement_score,
    commentCount: row.comment_count,
    relevanceScore: row.relevance_score,
    intent: row.intent,
    matchedKeywords: parseJson(row.matched_keywords_json, []),
    status: row.status,
    origin: row.origin,
  };
}

function actionRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    subjectKind: row.subject_kind,
    subjectId: row.subject_id,
    title: row.title,
    status: row.status,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    source: row.source,
  };
}

function historyRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    subjectKind: row.subject_kind,
    subjectId: row.subject_id,
    action: row.action,
    note: row.note,
    createdAt: row.created_at,
    source: row.source,
  };
}

function boundedLimit(value, fallback, max) {
  const number = Number(value ?? fallback);
  return Number.isInteger(number) && number > 0 ? Math.min(number, max) : fallback;
}

export class SqlBrandEvidenceStore {
  constructor({ database, transaction, schemaSql, journal = {}, interruptionTransaction = transaction }) {
    this.activeCollections = new Set();
    this.activeChecks = new Set();
    this.stopping = false;
    this.interruptAttempted = false;
    this.interruptJournaled = false;
    this.shutdownController = new AbortController();
    this.journal = journal;
    this.runTransaction = transaction;
    this.interruptionTransaction = interruptionTransaction;
    this.database = database;
    this.database.exec(schemaSql);
    this.database
      .prepare('INSERT OR IGNORE INTO brand_evidence_migrations(version, applied_at) VALUES (1, ?)')
      .run(new Date().toISOString());
    this.recoverInterruptedWork();
  }

  close() {
    try { this.stopOwnedWork(); }
    catch (error) { console.error(`Could not interrupt owned brand evidence: ${error.message}`); }
    finally { this.database.close(); }
  }

  stopOwnedWork(now = new Date().toISOString()) {
    this.stopping = true;
    this.shutdownController.abort();
    if (this.interruptAttempted) return;
    this.interruptAttempted = true;
    if (this.activeCollections.size === 0 && this.activeChecks.size === 0) return;
    const record = interruptionRecord([...this.activeCollections], [...this.activeChecks], normalizeTimestamp(now));
    try { this.interruptOwnedRecords([record]); }
    catch (error) {
      try { this.interruptJournaled = (this.journal.write?.(record) ?? false); }
      catch (journalError) { console.error(`Could not journal interrupted brand evidence: ${journalError.message}`); }
      throw error;
    }
    this.activeCollections.clear();
    this.activeChecks.clear();
  }

  recoverInterruptedWork() {
    try {
      const records = (this.journal.read?.() ?? []);
      if (!records.length) return;
      this.interruptOwnedRecords(records);
      for (const record of records) this.journal.remove?.(record);
    } catch (error) { console.error(`Could not recover interrupted brand evidence: ${error.message}`); }
  }

  interruptOwnedRecords(records) {
    this.interruptionTransaction(() => {
      const collection = this.database.prepare("UPDATE collection_runs SET status = 'error', error_message = 'Interrupted during backend shutdown', finished_at = ? WHERE id = ? AND status = 'running'");
      const counts = this.database.prepare(`SELECT COUNT(*) AS attempted,
        SUM(status = 'completed') AS completed, SUM(status != 'completed') AS failed,
        CASE WHEN SUM(status = 'completed') > 0 THEN CAST(SUM(status = 'completed' AND brand_mentioned = 1) AS REAL) / SUM(status = 'completed') ELSE NULL END AS mentionRate
        FROM evidence_observations WHERE check_id = ?`);
      const check = this.database.prepare(`UPDATE evidence_checks SET status = 'failed',
        attempted = MAX(attempted, ?), completed = MAX(completed, ?), failed = MAX(failed, ?),
        mention_rate = COALESCE(?, mention_rate), summary = 'Interrupted during backend shutdown', finished_at = ?
        WHERE id = ? AND status = 'running' AND trigger != 'imported' AND import_batch_id IS NULL`);
      for (const record of records) {
        for (const id of record.collections) collection.run(record.interruptedAt, id);
        for (const id of record.checks) {
          const row = counts.get(id);
          check.run(row.attempted, row.completed ?? 0, row.failed ?? 0, row.mentionRate, record.interruptedAt, id);
        }
      }
    });
  }

  transaction(work) { return this.runTransaction(work); }

  // Profiles -----------------------------------------------------------------

  getProfile(projectId) {
    return profileRow(this.database.prepare('SELECT * FROM brand_profiles WHERE project_id = ?').get(projectId));
  }

  normalizeProfile(input) {
    const schedule = input.schedule ?? null;
    if (schedule !== null && !SCHEDULES.includes(schedule)) {
      throw new BrandEvidenceError('schedule must be daily, weekly, or null');
    }
    return {
      brandName: text(input.brandName, 'brandName', { max: 120, required: true }),
      aliases: stringList(input.aliases, 'aliases', LIST_LIMITS.aliases),
      brandUrl: text(input.brandUrl, 'brandUrl', { max: 300 }),
      competitors: competitorList(input.competitors),
      keywords: stringList(input.keywords, 'keywords', LIST_LIMITS.keywords),
      targetCustomer: text(input.targetCustomer, 'targetCustomer', { max: 200 }),
      topics: stringList(input.topics, 'topics', LIST_LIMITS.topics),
      communities: stringList(input.communities, 'communities', LIST_LIMITS.communities),
      schedule,
      provider: normalizeProviderSettings(input.provider ?? { mode: 'free-ai' }),
    };
  }

  saveProfile(projectId, input, { source = 'site-health', sourceRecordId = null, importBatchId = null, now = new Date().toISOString() } = {}) {
    const profile = this.normalizeProfile(input);
    const existing = this.getProfile(projectId);
    this.database.prepare(`
      INSERT INTO brand_profiles(project_id, brand_name, aliases_json, brand_url, competitors_json, keywords_json,
        target_customer, topics_json, communities_json, schedule, provider_json, source, source_record_id,
        import_batch_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        brand_name = excluded.brand_name, aliases_json = excluded.aliases_json, brand_url = excluded.brand_url,
        competitors_json = excluded.competitors_json, keywords_json = excluded.keywords_json,
        target_customer = excluded.target_customer, topics_json = excluded.topics_json,
        communities_json = excluded.communities_json, schedule = excluded.schedule,
        provider_json = excluded.provider_json, updated_at = excluded.updated_at
    `).run(
      projectId,
      profile.brandName,
      JSON.stringify(profile.aliases),
      profile.brandUrl,
      JSON.stringify(profile.competitors),
      JSON.stringify(profile.keywords),
      profile.targetCustomer,
      JSON.stringify(profile.topics),
      JSON.stringify(profile.communities),
      profile.schedule,
      JSON.stringify(profile.provider),
      existing?.source ?? source,
      sourceRecordId,
      importBatchId,
      existing?.createdAt ?? now,
      now,
    );
    return this.getProfile(projectId);
  }

  listProfiles() {
    return this.database.prepare(`
      SELECT p.project_id, p.brand_name, p.schedule, p.source,
        (SELECT COUNT(*) FROM evidence_observations o WHERE o.project_id = p.project_id) AS observations,
        (SELECT MAX(observed_at) FROM evidence_observations o WHERE o.project_id = p.project_id) AS last_observed_at,
        (SELECT COUNT(*) FROM community_findings f WHERE f.project_id = p.project_id) AS findings,
        (SELECT COUNT(*) FROM evidence_actions a WHERE a.project_id = p.project_id AND a.status = 'open') AS open_actions
      FROM brand_profiles p ORDER BY p.brand_name COLLATE NOCASE
    `).all().map((row) => ({
      projectId: row.project_id,
      brandName: row.brand_name,
      schedule: row.schedule,
      source: row.source,
      observations: row.observations,
      lastObservedAt: row.last_observed_at,
      findings: row.findings,
      openActions: row.open_actions,
    }));
  }

  // Prompts ------------------------------------------------------------------

  addPrompt(projectId, promptText, { category = null, source = 'site-health', sourceRecordId = null, importBatchId = null, now = new Date().toISOString(), id = randomUUID() } = {}) {
    const value = text(promptText, 'prompt', { max: 2000, required: true });
    this.database.prepare(`
      INSERT INTO evidence_prompts(id, project_id, prompt_text, category, source, source_record_id, import_batch_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, value, text(category, 'category', { max: 80 }), source, sourceRecordId, importBatchId, now);
    return { id, projectId, promptText: value, category };
  }

  listPrompts(projectId) {
    return this.database
      .prepare('SELECT * FROM evidence_prompts WHERE project_id = ? ORDER BY created_at, rowid')
      .all(projectId)
      .map((row) => ({ id: row.id, projectId: row.project_id, promptText: row.prompt_text, category: row.category, source: row.source }));
  }

  removePrompt(projectId, promptId) {
    const result = this.database.prepare('DELETE FROM evidence_prompts WHERE id = ? AND project_id = ?').run(promptId, projectId);
    if (!result.changes) throw new BrandEvidenceError('prompt not found', 404);
    // Original prompts stay in observations, preserving historical evidence.
    return { removed: true };
  }

  upsertFinding(projectId, finding, now = new Date().toISOString()) {
    const existing = this.database.prepare(
      'SELECT id FROM community_findings WHERE project_id = ? AND source = ? AND source_record_id = ?',
    ).get(projectId, finding.source, finding.sourceRecordId);
    const id = existing?.id ?? randomUUID();
    this.database.prepare(`
      INSERT INTO community_findings(id, project_id, source, source_record_id, source_name,
        title, content, url, author, published_at, first_seen_at, last_seen_at,
        engagement_score, comment_count, relevance_score, intent, matched_keywords_json, status, origin)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 'site-health')
      ON CONFLICT(project_id, source, source_record_id) DO UPDATE SET
        title = excluded.title, content = excluded.content, last_seen_at = excluded.last_seen_at,
        engagement_score = excluded.engagement_score, comment_count = excluded.comment_count,
        relevance_score = excluded.relevance_score, matched_keywords_json = excluded.matched_keywords_json
    `).run(id, projectId, finding.source, finding.sourceRecordId, finding.sourceName,
      finding.title, finding.content ?? null, finding.url, finding.author ?? null,
      finding.publishedAt ?? null, now, now, finding.engagementScore ?? null,
      finding.commentCount ?? null, finding.relevanceScore, finding.intent,
      JSON.stringify(finding.matchedKeywords ?? []));
    return id;
  }

  startCollection(projectId, source, query, now = new Date().toISOString()) {
    if (this.stopping) throw new BrandEvidenceError('Brand evidence is shutting down', 503);
    const id = randomUUID();
    try { interruptionRecord([...this.activeCollections, id], [...this.activeChecks]); }
    catch { throw new BrandEvidenceError('Too much active brand evidence work', 503); }
    this.database.prepare(`
      INSERT INTO collection_runs(id, project_id, source, query, status, started_at)
      VALUES (?, ?, ?, ?, 'running', ?)
    `).run(id, projectId, source, query, now);
    this.activeCollections.add(id);
    return id;
  }

  finishCollection(id, { status, received = null, matched = null, errorMessage = null, payload = null }, now = new Date().toISOString()) {
    this.database.prepare(`
      UPDATE collection_runs SET status = ?, received = ?, matched = ?, error_message = ?,
        payload_json = ?, finished_at = ? WHERE id = ? AND status = 'running'
    `).run(status, received, matched, errorMessage, payload ? JSON.stringify(payload) : null, now, id);
    this.activeCollections.delete(id);
  }

  listCollections(projectId) {
    const recent=this.database.prepare('SELECT * FROM collection_runs WHERE project_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 30').all(projectId);
    const website=this.database.prepare("SELECT * FROM collection_runs WHERE project_id=? AND source='website' AND status='completed' ORDER BY started_at DESC,rowid DESC LIMIT 1").get(projectId);
    if(website&&!recent.some(row=>row.id===website.id))recent.push(website);
    return recent.map((row) => ({
      id: row.id, source: row.source, query: row.query, status: row.status,
      received: row.received, matched: row.matched, errorMessage: row.error_message,
      payload: parseJson(row.payload_json, null), startedAt: row.started_at, finishedAt: row.finished_at,
    }));
  }

  saveCommunityBrief(projectId, payload, now = new Date().toISOString()) {
    const id = randomUUID();
    this.database.prepare(`
      INSERT INTO community_briefs(id, project_id, status, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, projectId, payload.status, JSON.stringify(payload), now, now);
    return { id, ...payload, createdAt: now, updatedAt: now };
  }

  listCommunityBriefs(projectId) {
    return this.database.prepare('SELECT * FROM community_briefs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 5')
      .all(projectId).map((row) => ({ id: row.id, ...parseJson(row.payload_json, {}), createdAt: row.created_at, updatedAt: row.updated_at }));
  }

  updateCommunityDraft(projectId, briefId, draftId, body, title = null, now = new Date().toISOString()) {
    const row = this.database.prepare('SELECT * FROM community_briefs WHERE id = ? AND project_id = ?').get(briefId, projectId);
    if (!row) throw new BrandEvidenceError('brief not found', 404);
    const payload = parseJson(row.payload_json, {});
    const draft = (payload.drafts ?? []).find((item) => item.id === draftId);
    if (!draft) throw new BrandEvidenceError('draft not found', 404);
    draft.body = text(body, 'draft body', { max: 8000, required: true });
    if (title !== null && draft.kind === 'post') draft.title = text(title, 'post title', { max: 300, required: true });
    draft.editedAt = now;
    this.database.prepare('UPDATE community_briefs SET payload_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(payload), now, briefId);
    return draft;
  }

  // Checks and observations ----------------------------------------------------

  createCheck({ id = randomUUID(), projectId, channel = 'api-model', trigger = 'manual', status = 'running', sourceStatus = null, attempted = 0, completed = 0, failed = 0, mentionRate = null, summary = null, startedAt, finishedAt = null, source = 'site-health', sourceRecordId = null, importBatchId = null }) {
    if (this.stopping) throw new BrandEvidenceError('Brand evidence is shutting down', 503);
    if (status === 'running' && trigger !== 'imported' && !importBatchId) {
      try { interruptionRecord([...this.activeCollections], [...this.activeChecks, id]); }
      catch { throw new BrandEvidenceError('Too much active brand evidence work', 503); }
    }
    if (!CHANNELS.includes(channel)) throw new BrandEvidenceError('unknown evidence channel');
    this.database.prepare(`
      INSERT INTO evidence_checks(id, project_id, channel, trigger, status, source_status, attempted, completed, failed,
        mention_rate, summary, started_at, finished_at, source, source_record_id, import_batch_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, channel, trigger, status, sourceStatus, attempted, completed, failed, mentionRate, summary,
      startedAt, finishedAt, source, sourceRecordId, importBatchId);
    if (status === 'running' && trigger !== 'imported' && !importBatchId) this.activeChecks.add(id);
    return id;
  }

  finishCheck(id, { status, attempted, completed, failed, mentionRate, summary, finishedAt }) {
    this.database.prepare(`
      UPDATE evidence_checks SET status = ?, attempted = ?, completed = ?, failed = ?, mention_rate = ?, summary = ?, finished_at = ?
      WHERE id = ? AND status = 'running'
    `).run(status, attempted, completed, failed, mentionRate, summary, finishedAt, id);
    this.activeChecks.delete(id);
  }

  listChecks(projectId, { limit = 20 } = {}) {
    return this.database
      .prepare('SELECT * FROM evidence_checks WHERE project_id = ? ORDER BY started_at DESC, id LIMIT ?')
      .all(projectId, boundedLimit(limit, 20, 200))
      .map(checkRow);
  }

  getCheck(id) {
    const row = this.database.prepare('SELECT * FROM evidence_checks WHERE id = ?').get(id);
    return row ? checkRow(row) : null;
  }

  lastCheck(projectId) {
    const row = this.database
      .prepare("SELECT * FROM evidence_checks WHERE project_id = ? AND channel = 'api-model' ORDER BY started_at DESC LIMIT 1")
      .get(projectId);
    return row ? checkRow(row) : null;
  }

  apiModelPanelObservations(projectId, {brandDigest=null,allowLegacy=true}={}) {
    // Keep the newest successful answer for each configured prompt. A partial
    // refresh can update one intent without erasing another intent's evidence.
    return this.database.prepare(`
      WITH ranked AS (
        SELECT e.prompt_id, e.status, e.brand_mentioned, e.model, e.observed_at,
          ROW_NUMBER() OVER (PARTITION BY e.prompt_id ORDER BY c.started_at DESC, e.observed_at DESC, e.id DESC) AS rank
        FROM evidence_observations e
        JOIN evidence_checks c ON c.id = e.check_id AND c.project_id = e.project_id
        JOIN evidence_prompts p ON p.id = e.prompt_id AND p.project_id = e.project_id
        ${brandDigest?'LEFT JOIN _cloud_brand_check_identity i ON i.check_id=c.id':''}
        WHERE e.project_id = ? AND e.channel = 'api-model' AND e.status = 'completed'
          AND c.channel = 'api-model' AND c.status IN ('completed', 'partial')
          AND p.category IN ('panel-v1:brand', 'panel-v1:category', 'panel-v1:problem', 'panel-v1:comparison', 'panel-v1:use-case')
          ${brandDigest?'AND (i.brand_digest=? OR (?=1 AND i.check_id IS NULL))':''}
      ) SELECT prompt_id, status, brand_mentioned, model, observed_at FROM ranked WHERE rank = 1
    `).all(projectId,...(brandDigest?[brandDigest,Number(allowLegacy)]:[])).map(row => ({ promptId: row.prompt_id, status: row.status,
      brandMentioned: boolOrNull(row.brand_mentioned), model: row.model, observedAt: row.observed_at }));
  }

  findObservationByFingerprint(projectId, fingerprint) {
    return this.database
      .prepare('SELECT id FROM evidence_observations WHERE project_id = ? AND fingerprint = ? LIMIT 1')
      .get(projectId, fingerprint)?.id ?? null;
  }

  normalizeObservation(input) {
    if (!CHANNELS.includes(input.channel)) throw new BrandEvidenceError('observation channel must be api-model or consumer-assistant');
    if (!OBSERVATION_STATUSES.includes(input.status)) {
      throw new BrandEvidenceError('observation status must be completed, unavailable, or error');
    }
    const completed = input.status === 'completed';
    if (completed && !(typeof input.answerText === 'string' && input.answerText.trim())) {
      throw new BrandEvidenceError('a completed observation requires its answer text');
    }
    const analysis = completed ? input.analysis ?? {} : {};
    return {
      id: input.id ?? randomUUID(),
      projectId: text(input.projectId, 'projectId', { max: 120, required: true }),
      checkId: input.checkId ?? null,
      channel: input.channel,
      provider: text(input.provider, 'provider', { max: 80, required: true }),
      model: text(input.model, 'model', { max: 160 }) ?? 'unknown',
      promptId: input.promptId ?? null,
      promptText: text(input.promptText, 'promptText', { max: 4000, required: true }),
      status: input.status,
      errorMessage: completed ? null : text(input.errorMessage, 'errorMessage', { max: 300 }) ?? 'Provider unavailable',
      answerText: completed ? input.answerText : null,
      citations: completed ? (analysis.citations ?? []).slice(0, 50) : [],
      // Failures carry no verdict. NULL is "not observed", never "not mentioned".
      brandMentioned: completed ? Boolean(analysis.brandMentioned) : null,
      brandPosition: completed && Number.isInteger(analysis.brandPosition) ? analysis.brandPosition : null,
      brandSentiment: completed ? analysis.brandSentiment ?? null : null,
      competitors: completed ? analysis.competitorsMentioned ?? [] : [],
      brandCited: completed ? Boolean(analysis.brandCited) : null,
      latencyMs: Number.isFinite(input.latencyMs) ? Math.round(input.latencyMs) : null,
      observedAt: normalizeTimestamp(input.observedAt, 'observedAt'),
      source: input.source ?? 'site-health',
      sourceRecordId: input.sourceRecordId ?? null,
      importBatchId: input.importBatchId ?? null,
    };
  }

  recordObservation(input) {
    const observation = this.normalizeObservation(input);
    const fingerprint = observationFingerprint(observation);
    this.database.prepare(`
      INSERT INTO evidence_observations(id, project_id, check_id, channel, provider, model, prompt_id, prompt_text, status,
        error_message, answer_text, citations_json, brand_mentioned, brand_position, brand_sentiment, competitors_json,
        brand_cited, latency_ms, observed_at, fingerprint, source, source_record_id, import_batch_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      observation.id, observation.projectId, observation.checkId, observation.channel, observation.provider,
      observation.model, observation.promptId, observation.promptText, observation.status, observation.errorMessage,
      observation.answerText, JSON.stringify(observation.citations),
      observation.brandMentioned === null ? null : Number(observation.brandMentioned),
      observation.brandPosition, observation.brandSentiment, JSON.stringify(observation.competitors),
      observation.brandCited === null ? null : Number(observation.brandCited),
      observation.latencyMs, observation.observedAt, fingerprint, observation.source, observation.sourceRecordId,
      observation.importBatchId,
    );
    return { id: observation.id, fingerprint };
  }

  listObservations(projectId, { limit = 50 } = {}) {
    return this.database
      .prepare('SELECT * FROM evidence_observations WHERE project_id = ? ORDER BY observed_at DESC, id LIMIT ?')
      .all(projectId, boundedLimit(limit, 50, 500))
      .map(observationRow);
  }

  // Findings, actions and history --------------------------------------------

  listFindings(projectId, { limit = 50 } = {}) {
    return this.database.prepare(`
      SELECT * FROM community_findings WHERE project_id = ?
      ORDER BY CASE status WHEN 'new' THEN 0 WHEN 'reviewed' THEN 1 WHEN 'resolved' THEN 2 ELSE 3 END,
        relevance_score DESC, COALESCE(published_at, first_seen_at) DESC
      LIMIT ?
    `).all(projectId, boundedLimit(limit, 50, 500)).map(findingRow);
  }

  subjectExists(projectId, subjectKind, subjectId) {
    const table = { observation: 'evidence_observations', finding: 'community_findings', check: 'evidence_checks' }[subjectKind];
    if (!table) throw new BrandEvidenceError('subjectKind must be observation, finding, or check');
    return Boolean(this.database.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND project_id = ?`).get(subjectId, projectId));
  }

  appendHistory({ projectId, subjectKind, subjectId, action, note = null, createdAt = new Date().toISOString(), source = 'site-health', sourceRecordId = null, importBatchId = null, id = randomUUID() }) {
    this.database.prepare(`
      INSERT INTO evidence_history(id, project_id, subject_kind, subject_id, action, note, created_at, source, source_record_id, import_batch_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, subjectKind, subjectId, action, note, createdAt, source, sourceRecordId, importBatchId);
    return id;
  }

  updateFindingStatus(projectId, findingId, { status, note = null, now = new Date().toISOString() }) {
    if (!FINDING_STATUSES.includes(status)) throw new BrandEvidenceError('finding status must be new, reviewed, dismissed, or resolved');
    return this.transaction(() => {
      const result = this.database
        .prepare('UPDATE community_findings SET status = ? WHERE id = ? AND project_id = ?')
        .run(status, findingId, projectId);
      if (result.changes === 0) throw new BrandEvidenceError('finding not found', 404);
      this.appendHistory({
        projectId,
        subjectKind: 'finding',
        subjectId: findingId,
        action: status === 'new' ? 'reopened' : status,
        note: text(note, 'note', { max: 500 }),
        createdAt: now,
      });
      return findingRow(this.database.prepare('SELECT * FROM community_findings WHERE id = ?').get(findingId));
    });
  }

  createAction(projectId, { subjectKind, subjectId, title = null, now = new Date().toISOString() }) {
    if (!this.subjectExists(projectId, subjectKind, String(subjectId ?? ''))) {
      throw new BrandEvidenceError(`${subjectKind} not found in this project`, 404);
    }
    const label = text(title, 'title', { max: 200 }) ?? `Follow up ${subjectKind} evidence`;
    const id = randomUUID();
    return this.transaction(() => {
      this.database.prepare(`
        INSERT INTO evidence_actions(id, project_id, subject_kind, subject_id, title, status, created_at, source)
        VALUES (?, ?, ?, ?, ?, 'open', ?, 'site-health')
      `).run(id, projectId, subjectKind, subjectId, label, now);
      this.appendHistory({ projectId, subjectKind, subjectId, action: 'action-created', note: label, createdAt: now });
      return actionRow(this.database.prepare('SELECT * FROM evidence_actions WHERE id = ?').get(id));
    });
  }

  updateActionStatus(projectId, actionId, { status, now = new Date().toISOString() }) {
    if (!ACTION_STATUSES.includes(status)) throw new BrandEvidenceError('action status must be open or completed');
    return this.transaction(() => {
      const result = this.database.prepare(`
        UPDATE evidence_actions SET status = ?, completed_at = ? WHERE id = ? AND project_id = ?
      `).run(status, status === 'completed' ? now : null, actionId, projectId);
      if (result.changes === 0) throw new BrandEvidenceError('action not found', 404);
      const action = actionRow(this.database.prepare('SELECT * FROM evidence_actions WHERE id = ?').get(actionId));
      this.appendHistory({
        projectId,
        subjectKind: action.subjectKind,
        subjectId: action.subjectId,
        action: status === 'completed' ? 'action-completed' : 'action-reopened',
        note: action.title,
        createdAt: now,
      });
      return action;
    });
  }

  listActions(projectId, { limit = 50 } = {}) {
    return this.database.prepare(`
      SELECT * FROM evidence_actions WHERE project_id = ?
      ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC LIMIT ?
    `).all(projectId, boundedLimit(limit, 50, 500)).map(actionRow);
  }

  listHistory(projectId, { limit = 30 } = {}) {
    return this.database
      .prepare('SELECT * FROM evidence_history WHERE project_id = ? ORDER BY created_at DESC, id LIMIT ?')
      .all(projectId, boundedLimit(limit, 30, 500))
      .map(historyRow);
  }

  // Coverage is counted per channel and per status so an API model check and a
  // consumer-assistant capture are never blended, and failures never dilute the
  // mention rate.
  summary(projectId) {
    const rows = this.database.prepare(`
      SELECT channel, status, COUNT(*) AS count, SUM(CASE WHEN brand_mentioned = 1 THEN 1 ELSE 0 END) AS mentioned,
        SUM(CASE WHEN brand_cited = 1 THEN 1 ELSE 0 END) AS cited, MAX(observed_at) AS last_observed_at
      FROM evidence_observations WHERE project_id = ? GROUP BY channel, status
    `).all(projectId);
    const channels = Object.fromEntries(CHANNELS.map((channel) => {
      const own = rows.filter((row) => row.channel === channel);
      const count = (status) => own.find((row) => row.status === status)?.count ?? 0;
      const completedRow = own.find((row) => row.status === 'completed');
      const completed = count('completed');
      return [channel, {
        completed,
        unavailable: count('unavailable'),
        error: count('error'),
        mentioned: completedRow?.mentioned ?? 0,
        cited: completedRow?.cited ?? 0,
        mentionRate: completed > 0 ? (completedRow.mentioned ?? 0) / completed : null,
        lastObservedAt: own.map((row) => row.last_observed_at).filter(Boolean).sort().at(-1) ?? null,
      }];
    }));
    const findingCounts = Object.fromEntries(FINDING_STATUSES.map((status) => [status, 0]));
    for (const row of this.database
      .prepare('SELECT status, COUNT(*) AS count FROM community_findings WHERE project_id = ? GROUP BY status')
      .all(projectId)) findingCounts[row.status] = row.count;
    const openActions = this.database
      .prepare("SELECT COUNT(*) AS count FROM evidence_actions WHERE project_id = ? AND status = 'open'")
      .get(projectId).count;
    return { channels, findings: findingCounts, openActions };
  }

  projectView(projectId, { observationLimit = 50 } = {}) {
    return {
      schemaVersion: 'site-health.brand-evidence.v1',
      projectId,
      profile: this.getProfile(projectId),
      prompts: this.listPrompts(projectId),
      summary: this.summary(projectId),
      checks: this.listChecks(projectId, { limit: 20 }),
      observations: this.listObservations(projectId, { limit: observationLimit }),
      findings: this.listFindings(projectId, { limit: 50 }),
      actions: this.listActions(projectId, { limit: 50 }),
      history: this.listHistory(projectId, { limit: 30 }),
      collections: this.listCollections(projectId),
      communityBriefs: this.listCommunityBriefs(projectId),
    };
  }

  countsFor(projectId) {
    const count = (table) => this.database.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE project_id = ?`).get(projectId).count;
    return {
      profiles: this.getProfile(projectId) ? 1 : 0,
      prompts: count('evidence_prompts'),
      checks: count('evidence_checks'),
      observations: count('evidence_observations'),
      findings: count('community_findings'),
      actions: count('evidence_actions'),
      history: count('evidence_history'),
    };
  }
}
