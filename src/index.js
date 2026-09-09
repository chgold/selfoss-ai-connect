'use strict';
/*
 * Selfoss AI Connect — Servio Protocol sidecar
 * Wraps the Selfoss JSON API (self-hosted RSS reader & multipurpose feed aggregator, PHP).
 *
 * AUTH: session-cookie only. POST /login (form-encoded username+password) -> {success:true} + a
 *   Set-Cookie: PHPSESSID=<value>. The sidecar logs in lazily and caches the PHPSESSID cookie, then
 *   sends it on every request; on a 403 it re-logs-in once. (If Selfoss has no username/password
 *   configured, or the sidecar runs on the same host, requests are trusted without auth.)
 *
 * BASE URL (self-hosted): http://<host>   (most endpoints are at the ROOT, e.g. /items, /sources;
 *   only a few live under /api/, e.g. /api/about). Port is the standard 80/443.
 *
 * GOTCHAS: session cookie (NOT Bearer/Basic); login is form-encoded; most routes have NO /api/
 *   prefix; bulk /mark takes a JSON array [1,2,3] with Content-Type application/json; spout class
 *   names are backslash-separated (spouts\rss\feed → "spouts\\rss\\feed" in JSON); /items/sync
 *   requires a `since` param; the server may rotate the cookie via Set-Cookie — we refresh it.
 *
 * ENV:
 *   SELFOSS_URL      (e.g. http://localhost)
 *   SELFOSS_USER     (login username)
 *   SELFOSS_PASSWORD (login password)
 *   PORT             (default 3383)
 *   AICONNECT_EDITION (free|pro, default free)
 */

const express = require('express');
const fetch = require('node-fetch');

const EDITION = (process.env.AICONNECT_EDITION || 'free').toLowerCase();

let _cookie = null;

function config() {
  const base = (process.env.SELFOSS_URL || '').replace(/\/+$/, '');
  const user = process.env.SELFOSS_USER || '';
  const password = process.env.SELFOSS_PASSWORD || '';
  return { base, user, password };
}

function extractCookie(setCookie) {
  if (!setCookie) return null;
  const m = setCookie.match(/PHPSESSID=([^;]+)/);
  return m ? 'PHPSESSID=' + m[1] : null;
}

async function login() {
  const { base, user, password } = config();
  if (!base) { const e = new Error('SELFOSS_URL not configured'); e.statusCode = 500; e.code = 'config_error'; throw e; }
  if (!user) { const e = new Error('SELFOSS_USER not configured'); e.statusCode = 500; e.code = 'config_error'; throw e; }

  const body = new URLSearchParams({ username: user, password }).toString();
  let res;
  try {
    res = await fetch(base + '/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' }, body });
  } catch (err) {
    const e = new Error(`Selfoss login failed: ${err.message}`); e.statusCode = 502; e.code = 'upstream_unreachable'; throw e;
  }
  if (!res.ok) { const e = new Error(`Selfoss login rejected (${res.status})`); e.statusCode = res.status === 403 ? 401 : res.status; e.code = 'auth_failed'; throw e; }
  const cookie = extractCookie(res.headers.get('set-cookie'));
  if (!cookie) { const e = new Error('Selfoss login did not return a PHPSESSID cookie'); e.statusCode = 502; e.code = 'bad_upstream'; throw e; }
  _cookie = cookie;
  return _cookie;
}

async function cookie() {
  if (_cookie) return _cookie;
  return login();
}

async function api(path, { method = 'GET', query, form, json } = {}, _retried = false) {
  const { base } = config();
  const ck = await cookie();

  let url = base + path;
  if (query && Object.keys(query).length) {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      usp.append(k, String(v));
    }
    const qs = usp.toString();
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  }

  const headers = { 'Cookie': ck, 'Accept': 'application/json' };
  const opts = { method, headers };
  if (form !== undefined) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) { if (v === undefined || v === null) continue; usp.append(k, String(v)); }
    opts.body = usp.toString();
  } else if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(json);
  }

  let res;
  try {
    res = await fetch(url, opts);
  } catch (err) {
    const e = new Error(`Selfoss request failed: ${err.message}`); e.statusCode = 502; e.code = 'upstream_unreachable'; throw e;
  }

  if (res.status === 403 && !_retried) {
    _cookie = null;
    return api(path, { method, query, form, json }, true);
  }

  // refresh rotated cookie
  const rotated = extractCookie(res.headers.get('set-cookie'));
  if (rotated) _cookie = rotated;

  const text = await res.text();
  if (!res.ok) {
    let msg = `Selfoss API error ${res.status}`;
    if (text) { try { const j = JSON.parse(text); if (j.error || j.message) msg = j.error || j.message; } catch (_) { msg = text.slice(0, 300); } }
    const e = new Error(msg); e.statusCode = res.status; e.code = 'upstream_error'; throw e;
  }
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) { return text; }
}

function requireArg(args, name) {
  const v = args[name];
  if (v === undefined || v === null || v === '') { const e = new Error(`Missing required argument: ${name}`); e.statusCode = 400; e.code = 'invalid_argument'; throw e; }
  return v;
}

const tools = [
  {
    name: 'selfoss.list_items',
    description: 'List items (articles). type = unread|starred; optionally filter by tag, source, or search text.',
    input_schema: {
      type: 'object',
      required: [],
      properties: {
        type: { type: 'string', description: 'unread | starred (omit for all)' },
        tag: { type: 'string', description: 'Filter by tag' },
        source: { type: 'integer', description: 'Filter by source id' },
        search: { type: 'string', description: 'Full-text search' },
        offset: { type: 'integer', description: 'Pagination offset' },
        items: { type: 'integer', description: 'Max items to return (max 200)' },
      },
    },
    required_scope: 'read',
    handler: (a) => api('/items', { query: { type: a.type, tag: a.tag, source: a.source, search: a.search, offset: a.offset, items: a.items } }),
  },
  {
    name: 'selfoss.get_stats',
    description: 'Get item counts { all, unread, starred }, optionally with per-tag and per-source breakdowns.',
    input_schema: {
      type: 'object',
      required: [],
      properties: {
        tags: { type: 'boolean', description: 'Include per-tag stats' },
        sources: { type: 'boolean', description: 'Include per-source stats' },
      },
    },
    required_scope: 'read',
    handler: (a) => api('/stats', { query: { tags: a.tags, sources: a.sources } }),
  },
  {
    name: 'selfoss.mark_read',
    description: 'Mark a single item as read by its id.',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer', description: 'Item id' } } },
    required_scope: 'write',
    handler: (a) => api('/mark/' + encodeURIComponent(requireArg(a, 'id')), { method: 'POST' }),
  },
  {
    name: 'selfoss.mark_unread',
    description: 'Mark a single item as unread by its id.',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer', description: 'Item id' } } },
    required_scope: 'write',
    handler: (a) => api('/unmark/' + encodeURIComponent(requireArg(a, 'id')), { method: 'POST' }),
  },
  {
    name: 'selfoss.mark_many_read',
    description: 'Mark multiple items as read. ids is an array of item ids.',
    input_schema: { type: 'object', required: ['ids'], properties: { ids: { type: 'array', description: 'Array of item ids', items: { type: 'integer' } } } },
    required_scope: 'write',
    handler: (a) => api('/mark', { method: 'POST', json: requireArg(a, 'ids') }),
  },
  {
    name: 'selfoss.star_item',
    description: 'Star (favorite) an item by its id.',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer', description: 'Item id' } } },
    required_scope: 'write',
    handler: (a) => api('/starr/' + encodeURIComponent(requireArg(a, 'id')), { method: 'POST' }),
  },
  {
    name: 'selfoss.unstar_item',
    description: 'Unstar an item by its id.',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer', description: 'Item id' } } },
    required_scope: 'write',
    handler: (a) => api('/unstarr/' + encodeURIComponent(requireArg(a, 'id')), { method: 'POST' }),
  },
  {
    name: 'selfoss.list_sources',
    description: 'List all sources (feeds), ordered by title.',
    input_schema: { type: 'object', required: [], properties: {} },
    required_scope: 'read',
    handler: () => api('/sources/list'),
  },
  {
    name: 'selfoss.get_source_stats',
    description: 'Get per-source unread counts.',
    input_schema: { type: 'object', required: [], properties: {} },
    required_scope: 'read',
    handler: () => api('/sources/stats'),
  },
  {
    name: 'selfoss.list_spouts',
    description: 'List the available spout types (source connectors) and their parameters.',
    input_schema: { type: 'object', required: [], properties: {} },
    required_scope: 'read',
    handler: () => api('/sources/spouts'),
  },
  {
    name: 'selfoss.add_source',
    description: 'Add a source (feed). title, spout, and tags are required; url is required for the RSS spout. spout is a backslash class name, e.g. "spouts\\\\rss\\\\feed".',
    input_schema: {
      type: 'object',
      required: ['title', 'spout', 'tags'],
      properties: {
        title: { type: 'string', description: 'Source title' },
        spout: { type: 'string', description: 'Spout class, e.g. spouts\\rss\\feed' },
        tags: { type: 'array', description: 'Tags', items: { type: 'string' } },
        url: { type: 'string', description: 'Feed URL (required for RSS spout)' },
      },
    },
    required_scope: 'write',
    handler: (a) => api('/source', { method: 'POST', json: { title: requireArg(a, 'title'), spout: requireArg(a, 'spout'), tags: requireArg(a, 'tags'), url: a.url } }),
  },
  {
    name: 'selfoss.update_source',
    description: 'Update a source (feed) by its id.',
    input_schema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'integer', description: 'Source id' },
        title: { type: 'string', description: 'Source title' },
        spout: { type: 'string', description: 'Spout class' },
        tags: { type: 'array', description: 'Tags', items: { type: 'string' } },
        url: { type: 'string', description: 'Feed URL' },
      },
    },
    required_scope: 'write',
    handler: (a) => api('/source/' + encodeURIComponent(requireArg(a, 'id')), { method: 'POST', json: { title: a.title, spout: a.spout, tags: a.tags, url: a.url } }),
  },
  {
    name: 'selfoss.delete_source',
    description: 'Delete a source (feed) by its id.',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer', description: 'Source id' } } },
    required_scope: 'write',
    handler: (a) => api('/source/' + encodeURIComponent(requireArg(a, 'id')), { method: 'DELETE' }).then(() => ({ deleted: true, id: a.id })),
  },
  {
    name: 'selfoss.list_tags',
    description: 'List all tags with their colors and unread counts.',
    input_schema: { type: 'object', required: [], properties: {} },
    required_scope: 'read',
    handler: () => api('/tags'),
  },
];

function loadPro(list) {
  if (EDITION !== 'pro') return list;
  return list;
}

const allTools = loadPro(tools.slice());

function buildManifest() {
  return {
    protocol: 'servio/1.0',
    name: 'Selfoss AI Connect',
    version: '1.0.0',
    edition: EDITION,
    tools: allTools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.input_schema,
      required_scope: t.required_scope,
    })),
  };
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.get('/health', (req, res) => res.json({ ok: true, tools: allTools.length }));
  app.get('/api/aiconnect-manifest', (req, res) => res.json(buildManifest()));

  app.post('/api/aiconnect-tools/:name', async (req, res) => {
    const tool = allTools.find((t) => t.name === req.params.name);
    if (!tool) return res.status(404).json({ success: false, code: 'tool_not_found', error: `Unknown tool: ${req.params.name}` });
    try {
      const data = await tool.handler(req.body || {});
      res.json({ success: true, data });
    } catch (err) {
      const status = err.statusCode || 500;
      res.status(status).json({ success: false, code: err.code || 'error', error: err.message || 'Internal error' });
    }
  });

  return app;
}

if (require.main === module) {
  const port = process.env.PORT || 3383;
  createApp().listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`Selfoss AI Connect sidecar listening on :${port} (edition=${EDITION}, tools=${allTools.length})`);
  });
}

module.exports = { createApp, buildManifest, allTools, tools };
