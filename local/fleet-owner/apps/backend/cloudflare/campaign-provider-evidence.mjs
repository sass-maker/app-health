// Resolve the pinned parser's entry explicitly for the neutral Worker bundle.
import { SaxesParser } from 'saxes/saxes.js';
import { parse } from 'parse5';
import { boundedBrandResponse } from './brand-http.mjs';

const timeoutMs = 6000;
const byteLimit = 256_000;
const dcNamespace = 'http://purl.org/dc/elements/1.1/';
const itemFields = new Set(['link', 'guid', 'title', 'pubDate']);
const channelFields = new Set(['link', 'title']);
const unavailable = () => new Error('Unqualified public provider evidence');

// The fallback is a provider-published interface, not an alternate acquisition
// of the blocked page. No authentication, redirects, browser emulation or
// unbounded body reads are permitted on any of these requests.
async function publicDocument(url, fetchImpl, accept, acceptedTypes) {
  const deadline = Date.now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  const timedOut = () => signal.aborted || Date.now() > deadline;
  let status = null;
  try {
    const response = await fetchImpl(url, { redirect: 'manual', signal, headers: {
      accept, 'user-agent': 'AppHealth/1.0 public campaign evidence',
    } });
    status = response.status;
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    let failure = null;
    if (response.redirected || (response.url && response.url !== url) || (status >= 300 && status < 400)) failure = 'PROVIDER_REDIRECTED';
    else if (status === 429) failure = 'PROVIDER_RATE_LIMITED';
    else if (status !== 200) failure = 'PROVIDER_HTTP_UNAVAILABLE';
    else if (!acceptedTypes.includes(mime)) failure = 'PROVIDER_CONTENT_TYPE';
    if (failure) {
      void response.body?.cancel().catch(() => {});
      return { status, failure };
    }
    const body = await boundedBrandResponse(response, byteLimit, signal);
    if (timedOut()) return { status, failure: 'PROVIDER_TIMEOUT' };
    if (!body.byteLength) return { status, failure: 'PROVIDER_BODY_UNAVAILABLE' };
    return { status, body, signal, deadline };
  } catch {
    return { status, failure: timedOut() ? 'PROVIDER_TIMEOUT' : status === null ? 'PROVIDER_FETCH_FAILED' : 'PROVIDER_BODY_UNAVAILABLE' };
  }
}

function directField(tag, parent) {
  if (parent?.kind === 'channel' && !tag.uri && channelFields.has(tag.local)) return tag.local;
  if (parent?.kind !== 'item') return null;
  if (!tag.uri && itemFields.has(tag.local)) return tag.local;
  if (tag.uri === dcNamespace && tag.local === 'creator') return 'creator';
  return null;
}

// Parse only direct RSS 2.0 channel/item metadata. Saxes validates XML and
// namespaces; DTDs and nested metadata are denied, and CDATA in descriptions
// cannot manufacture an item. Fields and work are limited independently of
// the bounded response body.
export function parseMediumAuthorFeed(text, { signal, deadline = Infinity } = {}) {
  const stack = [], items = [];
  const channel = Object.create(null);
  let channels = 0, tokens = 0;
  const budget = () => {
    if (++tokens > 50_000 || signal?.aborted || Date.now() > deadline) throw unavailable();
  };
  const parser = new SaxesParser({ xmlns: true });
  parser.on('error', () => { throw unavailable(); });
  parser.on('doctype', () => { throw unavailable(); });
  parser.on('opentag', tag => {
    budget();
    if (stack.length >= 64) throw unavailable();
    const parent = stack.at(-1);
    const frame = { kind: 'ignored' };
    if (!parent) {
      if (tag.uri || tag.local !== 'rss' || tag.attributes.version?.value !== '2.0') throw unavailable();
      frame.kind = 'rss';
    } else if (parent.kind === 'rss') {
      if (tag.uri || tag.local !== 'channel' || ++channels !== 1) throw unavailable();
      frame.kind = 'channel'; frame.data = channel;
    } else if (parent.kind === 'channel' && !tag.uri && tag.local === 'item') {
      if (items.length >= 100) throw unavailable();
      frame.kind = 'item'; frame.data = Object.create(null);
    } else if (parent.kind === 'field') throw unavailable();
    else {
      const field = directField(tag, parent);
      if (field) { frame.kind = 'field'; frame.field = field; frame.text = ''; }
    }
    stack.push(frame);
  });
  const append = text => {
    budget();
    const frame = stack.at(-1);
    if (frame?.kind !== 'field') return;
    frame.text += text;
    if (frame.text.length > 4096) throw unavailable();
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    budget();
    const frame = stack.pop();
    if (frame.kind === 'field') {
      const data = stack.at(-1).data;
      if (Object.hasOwn(data, frame.field)) throw unavailable();
      // URL identity uses the exact provider field text, including any
      // whitespace or non-ASCII characters that would alter a URL.
      data[frame.field] = frame.field === 'link' || frame.field === 'guid' ? frame.text : frame.text.trim();
    } else if (frame.kind === 'item') items.push(frame.data);
  });
  parser.write(text).close();
  if (stack.length || channels !== 1 || !channel.link || !channel.title) throw unavailable();
  return { channel, items };
}

function mediumPathMatches(value, expectedPath) {
  if (typeof value !== 'string') return false;
  const exact = `https://medium.com${expectedPath}`;
  if (value === exact) return true;
  const suffix = value.slice(exact.length);
  return value.startsWith(exact) && /^\?source=rss-[A-Za-z0-9_-]{1,200}$/u.test(suffix);
}
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function rssPublicationTime(value) {
  // RSS uses RFC 822 dates. Require a complete timezone-qualified publication
  // stamp and verify calendar fields before converting to UTC.
  const fields = /^(?:(Sun|Mon|Tue|Wed|Thu|Fri|Sat), )?([0-9]{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([0-9]{4}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) (GMT|UTC|[+-][0-9]{4})$/u.exec(value ?? '');
  if (!fields) return NaN;
  const [, weekday, dayText, monthText, yearText, hourText, minuteText, secondText, zone] = fields;
  const year = Number(yearText), month = months.indexOf(monthText), day = Number(dayText);
  const hour = Number(hourText), minute = Number(minuteText), second = Number(secondText);
  if (year < 1970 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return NaN;
  const wallTime = Date.UTC(year, month, day, hour, minute, second);
  const calendar = new Date(wallTime);
  if (calendar.getUTCDate() !== day || calendar.getUTCMonth() !== month || (weekday && weekdays[calendar.getUTCDay()] !== weekday)) return NaN;
  if (zone === 'GMT' || zone === 'UTC') return wallTime;
  const zoneHours = Number(zone.slice(1, 3)), zoneMinutes = Number(zone.slice(3));
  if (zoneHours > 23 || zoneMinutes > 59) return NaN;
  return wallTime - (zone[0] === '-' ? -1 : 1) * (zoneHours * 60 + zoneMinutes) * 60_000;
}
async function loadMediumFeed(author, fetchImpl) {
  try {
    const metadataUrl = `https://medium.com/feed/@${author}`;
    const document = await publicDocument(metadataUrl, fetchImpl, 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8',
      ['application/rss+xml', 'application/xml', 'text/xml']);
    if (!document.body) return null;
    const feed = parseMediumAuthorFeed(new TextDecoder('utf-8', { fatal: true }).decode(document.body), document);
    if (!mediumPathMatches(feed.channel.link, `/@${author}`)) return null;
    return { metadataUrl, items: feed.items };
  } catch { return null; }
}
function providerProof(candidate, now, htmlHttpStatus, metadataUrl, provenance, metadataSource, metadataId, extra = {}) {
  return { ...candidate, state: 'externally-verified', checkedAt: now, firstVerifiedAt: now,
    httpStatus: htmlHttpStatus, provenance, metadataSource, metadataUrl, metadataHttpStatus: 200, metadataId, ...extra };
}

export async function publicMediumArticle(candidate, now, fetchImpl, htmlHttpStatus, cache) {
  if (candidate.provider !== 'medium') return null;
  try {
    // Only the canonical provider spelling is supported by this fallback.
    // Never normalize alternate URL syntaxes or encoded traversal/aliases.
    const match = /^https:\/\/medium\.com(\/@([A-Za-z0-9_.-]{1,96})\/[A-Za-z0-9_-]+-([a-f0-9]{12}))$/u.exec(candidate.resultUrl);
    if (!match) return null;
    const [, path, author, postId] = match;
    // Share an in-flight promise (including failure) within this refresh only.
    // Two approved articles by one author consume at most one RSS request.
    if (!cache.has(author)) cache.set(author, loadMediumFeed(author, fetchImpl));
    const feed = await cache.get(author);
    if (!feed) return null;
    const guid = `https://medium.com/p/${postId}`;
    const matching = feed.items.filter(row => mediumPathMatches(row.link, path) || row.guid === guid);
    if (matching.length !== 1) return null;
    const item = matching[0], published = rssPublicationTime(item.pubDate);
    if (!mediumPathMatches(item.link, path) || item.guid !== guid || !item.title || !item.creator ||
        !Number.isFinite(published) || published <= 0 || published > Date.parse(now) + 300_000) return null;
    return providerProof(candidate, now, htmlHttpStatus, feed.metadataUrl, 'provider-rss', 'medium-author-rss', postId,
      { publishedAt: new Date(published).toISOString() });
  } catch { return null; }
}

const htmlNamespace = 'http://www.w3.org/1999/xhtml';
const inertElements = new Set(['template', 'noscript', 'script', 'style']);
const closedElements = new Set(['dialog', 'details']);
const hiddenClasses = new Set(['hidden', 'd-none', 'sr-only', 'visually-hidden']);
function attributesOf(node) {
  return new Map((node.attrs ?? []).filter(attribute => !attribute.namespace).map(({ name, value }) => [name, value]));
}
function classesOf(attributes) {
  return (attributes.get('class') ?? '').split(/[\t\n\f\r ]+/u);
}
function excludedIdentityElement(tag, attributes, classes) {
  // This is a provider identity check, not CSS rendering. Decline any inline
  // styles along an identity path instead of trying to interpret CSS escapes,
  // priorities, custom properties or declarations that could hide the links.
  return inertElements.has(tag) || (closedElements.has(tag) && !attributes.has('open')) ||
    attributes.has('hidden') || attributes.has('inert') || attributes.get('aria-hidden')?.trim().toLowerCase() === 'true' ||
    Boolean(attributes.get('style')?.trim()) || classes.some(token => hiddenClasses.has(token));
}
function hasDocumentBase(html, withinBudget) {
  const stack = [html];
  while (stack.length) {
    if (!withinBudget()) return true;
    const node = stack.pop();
    if (node.namespaceURI === htmlNamespace && node.tagName === 'base' && attributesOf(node).has('href')) return true;
    // Active document descendants include hidden elements and foreign-object
    // subtrees. Detached template contents are separate from childNodes.
    for (const child of node.childNodes ?? []) stack.push(child);
  }
  return false;
}
function noteIdentity(text, metadataUrl, { signal, deadline }) {
  const tree = parse(text);
  const html = tree.childNodes.find(node => node.tagName === 'html');
  let visited = 0;
  const withinBudget = () => ++visited <= 50_000 && !signal.aborted && Date.now() <= deadline;
  if (!html || hasDocumentBase(html, withinBudget)) return null;
  const rootAttributes = attributesOf(html);
  if (excludedIdentityElement('html', rootAttributes, classesOf(rootAttributes))) return null;
  const stack = html.childNodes.filter(node => node.tagName === 'head' || node.tagName === 'body')
    .map(node => ({ node, region: node.tagName, note: null }));
  const notes = [], metadata = { url: [], author: [] };
  while (stack.length) {
    if (!withinBudget()) return null;
    const { node, region, note: parentNote } = stack.pop();
    if (node.namespaceURI !== htmlNamespace) continue;
    const tag = node.tagName;
    const attributes = attributesOf(node);
    const classes = classesOf(attributes);
    if (excludedIdentityElement(tag, attributes, classes)) continue;
    if (region === 'head' && tag === 'meta') {
      if (attributes.get('property') === 'og:url') metadata.url.push(attributes.get('content'));
      if (attributes.get('name') === 'author') metadata.author.push(attributes.get('content'));
    }
    let note = parentNote;
    // The official embed uses a nested feedItem wrapper for its Note
    // header. Both anchors must belong to the same outer Note container.
    if (!note && region === 'body' && tag === 'div' && classes.some(token => /^feedItem-[A-Za-z0-9_-]{1,100}$/u.test(token))) {
      note = { titledLinks: new Set(), links: new Set() };
      notes.push(note);
    }
    if (note && tag === 'a') {
      const href = attributes.get('href');
      if (href && href.length <= 2000) {
        note.links.add(href);
        if (attributes.get('title')?.trim()) note.titledLinks.add(href);
      }
    }
    for (const child of node.childNodes ?? []) stack.push({ node: child, region, note });
  }
  if (metadata.url.length !== 1 || metadata.url[0] !== metadataUrl || metadata.author.length !== 1 ||
      !metadata.author[0]?.trim() || notes.length !== 1) return null;
  return notes[0];
}

export function substackNoteTarget(candidate) {
  if (candidate.provider !== 'substack') return null;
  const match = /^https:\/\/substack\.com(\/@[A-Za-z0-9_.-]{1,96}\/note\/c-([1-9][0-9]{0,19}))$/u.exec(candidate.resultUrl);
  if (!match) return null;
  const [, path, noteId] = match;
  return { path, noteId, metadataUrl: `https://substack.com/embed/c/${noteId}` };
}

async function loadSubstackIdentity(metadataUrl, fetchImpl) {
  const document = await publicDocument(metadataUrl, fetchImpl, 'text/html', ['text/html']);
  const { status } = document;
  if (document.failure) return { status, failure: document.failure };
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(document.body);
    const identity = noteIdentity(text, metadataUrl, document);
    if (document.signal.aborted || Date.now() > document.deadline) return { status, failure: 'PROVIDER_TIMEOUT' };
    if (identity) return { status, identity };
    return { status, failure: 'PROVIDER_IDENTITY_UNQUALIFIED' };
  } catch {
    return { status, failure: 'PROVIDER_BODY_UNAVAILABLE' };
  }
}

export async function publicSubstackNote(candidate, target, now, fetchImpl, cache) {
  const { path, noteId, metadataUrl } = target;
  // Cache the completed bounded identity, not the body and its expired network
  // deadline. Later aliases share the GET while qualifying their own links.
  if (!cache.has(metadataUrl)) cache.set(metadataUrl, loadSubstackIdentity(metadataUrl, fetchImpl));
  const result = await cache.get(metadataUrl);
  const observation = { checkedAt: now, metadataSource: 'substack-note-embed', metadataUrl, metadataHttpStatus: result.status };
  if (result.failure) return { ...observation, state: 'unavailable', failure: result.failure };
  if (!result.identity.titledLinks.has(path) || !result.identity.links.has(candidate.resultUrl))
    return { ...observation, state: 'unavailable', failure: 'PROVIDER_IDENTITY_UNQUALIFIED' };
  return { ...observation, state: 'externally-verified', firstVerifiedAt: now, provenance: 'provider-embed', metadataId: noteId };
}
