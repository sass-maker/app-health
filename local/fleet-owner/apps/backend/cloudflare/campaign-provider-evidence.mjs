// Resolve the pinned parser's entry explicitly for the neutral Worker bundle.
import { SaxesParser } from 'saxes/saxes.js';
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
  const response = await fetchImpl(url, { redirect: 'manual', signal, headers: {
    accept, 'user-agent': 'AppHealth/1.0 public campaign evidence',
  } });
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (response.status !== 200 || response.redirected || (response.url && response.url !== url) || !acceptedTypes.includes(mime)) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const body = await boundedBrandResponse(response, byteLimit, signal);
  if (!body.byteLength || signal.aborted || Date.now() > deadline) return null;
  return { body, signal, deadline };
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
      data[frame.field] = frame.text.trim();
    } else if (frame.kind === 'item') items.push(frame.data);
  });
  parser.write(text).close();
  if (stack.length || channels !== 1 || !channel.link || !channel.title) throw unavailable();
  return { channel, items };
}

function mediumPathMatches(value, expectedPath) {
  try {
    const url = new URL(value), tracking = [...url.searchParams];
    return url.origin === 'https://medium.com' && !url.username && !url.password && !url.hash &&
      !/%(?:00|2e|2f|5c|25)/iu.test(url.pathname) && decodeURIComponent(url.pathname) === expectedPath &&
      (!tracking.length || (tracking.length === 1 && tracking[0][0] === 'source' && /^rss-[A-Za-z0-9_-]{1,200}$/u.test(tracking[0][1])));
  } catch { return false; }
}
async function loadMediumFeed(author, fetchImpl) {
  try {
    const metadataUrl = `https://medium.com/feed/@${author}`;
    const document = await publicDocument(metadataUrl, fetchImpl, 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8',
      ['application/rss+xml', 'application/xml', 'text/xml']);
    if (!document) return null;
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
    const path = decodeURIComponent(new URL(candidate.resultUrl).pathname);
    const match = path.match(/^\/@([A-Za-z0-9_.-]{1,96})\/[^/?#]+-([a-f0-9]{12})$/u);
    if (!match) return null;
    const [, author, postId] = match;
    // Share an in-flight promise (including failure) within this refresh only.
    // Two approved articles by one author consume at most one RSS request.
    if (!cache.has(author)) cache.set(author, loadMediumFeed(author, fetchImpl));
    const feed = await cache.get(author);
    if (!feed) return null;
    const guid = `https://medium.com/p/${postId}`;
    const matching = feed.items.filter(row => mediumPathMatches(row.link, path) || row.guid === guid);
    if (matching.length !== 1) return null;
    const item = matching[0], published = Date.parse(item.pubDate ?? '');
    if (!mediumPathMatches(item.link, path) || item.guid !== guid || !item.title || !item.creator ||
        !Number.isFinite(published) || published <= 0 || published > Date.parse(now) + 300_000) return null;
    return providerProof(candidate, now, htmlHttpStatus, feed.metadataUrl, 'provider-rss', 'medium-author-rss', postId,
      { publishedAt: new Date(published).toISOString() });
  } catch { return null; }
}

export async function publicSubstackNote(candidate, now, fetchImpl, htmlHttpStatus) {
  if (candidate.provider !== 'substack') return null;
  try {
    const path = new URL(candidate.resultUrl).pathname;
    const match = path.match(/^\/@[A-Za-z0-9_.-]{1,96}\/note\/c-([1-9][0-9]{0,19})$/u);
    if (!match) return null;
    const noteId = match[1], metadataUrl = `https://substack.com/embed/c/${noteId}`;
    const document = await publicDocument(metadataUrl, fetchImpl, 'text/html', ['text/html']);
    if (!document) return null;
    let metaCount = 0, authorMetaCount = 0, exactMeta = false, author = false, titledRelative = false, exactAbsolute = false;
    const parser = new HTMLRewriter()
      .on('meta[property="og:url"]', { element(element) { metaCount++; exactMeta = element.getAttribute('content') === metadataUrl; } })
      .on('meta[name="author"]', { element(element) { authorMetaCount++; author = Boolean(element.getAttribute('content')?.trim()); } })
      .on('a[href]', { element(element) {
        const href = element.getAttribute('href');
        if (href === path && element.getAttribute('title')?.trim()) titledRelative = true;
        if (href === candidate.resultUrl) exactAbsolute = true;
      } });
    // The official external embed renders the note with its identity metadata
    // and both primary and absolute permalink anchors. Merely echoing the
    // requested numeric ID or returning generic HTML is insufficient.
    await parser.transform(new Response(document.body, { headers: { 'content-type': 'text/html; charset=utf-8' } })).arrayBuffer();
    if (document.signal.aborted || Date.now() > document.deadline || metaCount !== 1 || authorMetaCount !== 1 || !exactMeta || !author || !titledRelative || !exactAbsolute) return null;
    return providerProof(candidate, now, htmlHttpStatus, metadataUrl, 'provider-embed', 'substack-note-embed', noteId);
  } catch { return null; }
}
