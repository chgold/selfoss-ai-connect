'use strict';
/**
 * Selfoss AI Connect - core (free) tools. READ ONLY: every tool has required_scope 'read'. Marking read / starring, adding / changing / deleting sources, running feed updates and OPML import / export
 * belong to the Pro package (separate; user confirmation there) or are gone. Built against Selfoss 2.19 - every route was called live (curl-verify file).
 * ISOLATION: Selfoss has ONE account, so what the agent may see is decided here: GET-only allow-list, hide-lists (tags, sources, domains; Selfoss private "." tags hidden by default), link / text redaction,
 * no search oracle, aggregates computed from the visible items (see services/selfossApi.js).
 */
const { v, bad } = require('./services/selfossApi');

const intIn = (p, k, def, min, max) => (p[k] === undefined || p[k] === null || p[k] === '' ? def : v.int(p[k], k, min, max));
const opt = (p, k) => (p[k] === undefined || p[k] === null || p[k] === '' ? undefined : p[k]);
const TYPES = ['newest', 'unread', 'starred'];
const S = {
  id: { type: 'string', description: 'numeric id as the list tools return it' },
  page: { type: 'integer', description: 'page number, 1-based (default 1)' },
  pageSize: (def) => ({ type: 'integer', description: `items per page (default ${def}, max 100)` }),
  type: { type: 'string', enum: TYPES, description: 'newest (all, default), unread or starred' },
  tag: { type: 'string', description: 'only items of sources with this tag (name as listTags returns it)' },
  source: { type: 'string', description: 'only items of this source (numeric id from listSources)' },
};

function tools(api) {
  const T = [];
  const add = (name, description, properties, required, handler) => T.push({
    name: `selfoss.${name}`, description, required_scope: 'read',
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: async (params) => {
      const p = params || {};
      for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(properties, k) && k !== 'confirmation_id') throw bad(`unknown parameter: ${k}`);
      return handler(p);
    },
  });
  const paging = (p, def = 25) => ({ page: intIn(p, 'page', 1, 1, 100000), size: intIn(p, 'page_size', def, 1, 100) });
  const shape = (rows, pg, key, extra = {}) => { const part = rows.slice((pg.page - 1) * pg.size, pg.page * pg.size); return { page: pg.page, page_size: pg.size, total: rows.length, count: part.length, [key]: part, ...extra }; };
  const trunc = (x) => (x.truncated ? { truncated: true, note: 'only the newest 2000 matching items were examined' } : {});
  const type = (p) => { const t = opt(p, 'type'); if (t === undefined) return undefined; if (!TYPES.includes(t)) throw bad('type must be newest, unread or starred'); return t === 'newest' ? undefined : t; };

  add('getServerInfo', 'Check that Selfoss answers: version, whether it runs in public mode, and how many items (all, unread, starred), sources and tags the agent may see. Settings, sessions and passwords are not returned.', {}, [], async () => {
    const a = await api.about(); const r = await api.items({}); let sources;
    try { sources = (await api.sources()).items.length; } catch (e) { if (e.code !== 'upstream_auth_error') throw e; }
    return { reachable: true, ...a, logged_in_mode: !!api.cfg().user, item_count: r.items.length, unread_count: r.items.filter((i) => i.unread).length, starred_count: r.items.filter((i) => i.starred).length, source_count: sources, hide_lists_active: api.hiddenAny(api.cfg()), ...trunc(r) };
  });

  add('listItems', 'List the feed items in pages, newest first: title, link (secret parts masked), plain-text content (credential lines masked), author, date, unread / starred flags, source and tags. Optional filters type (unread / starred), tag and source. Items of hidden sources are not listed.',
    { type: S.type, tag: S.tag, source: S.source, page: S.page, page_size: S.pageSize(25) }, [], async (p) => {
      const pg = paging(p); const tag = opt(p, 'tag') === undefined ? undefined : v.tag(p.tag); const source = opt(p, 'source') === undefined ? undefined : v.id(p.source, 'source');
      if (tag && api.tagHiddenName(tag)) return shape([], pg, 'items');
      const r = await api.items({ type: type(p), tag, source }); return shape(r.items, pg, 'items', trunc(r));
    });

  add('searchItems', 'Search the feed items. The words must appear in what you are allowed to see: title, text, source name, tags or the link with secrets masked - never in a masked part. Optional type filter. Items of hidden sources are not found.',
    { query: { type: 'string', description: 'search text (1-200 characters); every word must appear' }, type: S.type, page: S.page, page_size: S.pageSize(25) }, ['query'], async (p) => {
      const pg = paging(p); const q = v.text(p.query, 'query', 200); const r = await api.items({ type: type(p), q }); return shape(r.items, pg, 'items', trunc(r));
    });

  add('getItem', 'One feed item by numeric id (same fields as listItems). A missing id and an item of a hidden source both answer "not found".', { id: S.id }, ['id'], async (p) => ({ item: await api.item(p.id) }));

  add('listSources', 'List the feed sources in pages: id, title, tags, kind (feed type), the feed URL with secrets masked, last error and last entry date. Spout parameters (passwords, tokens) are never returned. Hidden sources are not listed. Needs the Selfoss login.',
    { page: S.page, page_size: S.pageSize(50) }, [], async (p) => { const pg = paging(p, 50); const r = await api.sources(); return shape(r.items, pg, 'sources'); });

  add('getSource', 'One feed source by numeric id (same fields as listSources). A missing id and a hidden source both answer "not found".', { id: S.id }, ['id'], async (p) => {
    const id = v.id(p.id); const s = (await api.sources()).items.find((x) => String(x.id) === id); if (!s) throw Object.assign(new Error('Not found'), { code: 'not_found', statusCode: 404 }); return { source: s };
  });

  add('listTags', 'List the tags in pages, alphabetical: name, number of visible sources and visible items, unread items. Hidden tags are not listed; the counts come from the visible items only.', { page: S.page, page_size: S.pageSize(100) }, [], async (p) => {
    const pg = paging(p, 100); const [r, srcs] = await Promise.all([api.items({}), api.sources().catch((e) => { if (e.code === 'upstream_auth_error') return { items: [] }; throw e; })]); const m = {};
    const row = (n) => (m[n] = m[n] || { name: n, sources: 0, items: 0, unread: 0 });
    for (const s of srcs.items) for (const t of s.tags) row(t).sources++;
    for (const i of r.items) for (const t of i.tags) { const x = row(t); x.items++; if (i.unread) x.unread++; }
    return shape(Object.values(m).sort((a, b) => a.name.localeCompare(b.name)), pg, 'tags', trunc(r));
  });

  add('getFeedOverview', 'A summary of the reader: item, unread and starred counts, unread per source (top 10), the ten tags with most unread items and the five newest items. Hidden sources and tags are not counted (Selfoss own totals include them).', {}, [], async () => {
    const r = await api.items({}); const bySrc = {}; const byTag = {};
    for (const i of r.items) { if (i.unread) { bySrc[i.source] = (bySrc[i.source] || { id: i.source_id, name: i.source, unread: 0 }); bySrc[i.source].unread++; for (const t of i.tags) byTag[t] = (byTag[t] || 0) + 1; } }
    return { items: r.items.length, unread: r.items.filter((i) => i.unread).length, starred: r.items.filter((i) => i.starred).length,
      unread_by_source: Object.values(bySrc).sort((a, b) => b.unread - a.unread || a.name.localeCompare(b.name)).slice(0, 10), unread_by_tag: Object.entries(byTag).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10).map(([name, unread]) => ({ name, unread })),
      latest: r.items.slice(0, 5).map((i) => ({ id: i.id, title: i.title, published: i.published, source: i.source })), ...trunc(r) };
  });

  return T;
}

module.exports = { tools };
