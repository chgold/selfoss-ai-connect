'use strict';
/**
 * Selfoss upstream client (Selfoss JSON API, verified live on 2.19). READ ONLY: GET requests to a fixed allow-list of paths; the one POST is the login that creates the session.
 *
 * ENV (operator only, never taken from a tool call):
 *   SELFOSS_URL              e.g. https://rss.example.com   (a sub-path install works too)
 *   SELFOSS_USER / SELFOSS_PASSWORD   the single Selfoss login (Selfoss has ONE account; it can also write, so the GET allow-list below is the read-only guarantee). Memory only, never returned or logged.
 *                            Without them the sidecar reads as an anonymous visitor: works only when Selfoss runs with public=1 (Selfoss itself then refuses every write and hides its own private "." tags); the source tools need the login.
 *   SELFOSS_HIDDEN_TAGS      optional, comma separated tag names or globs (private, secret-*): items of a source with such a tag do not exist for the agent, the tags are not listed.
 *                            Selfoss' own private tags (names starting with ".") are hidden by default; SELFOSS_SHOW_PRIVATE_TAGS=1 shows them.
 *   SELFOSS_HIDDEN_SOURCES   optional, comma separated source titles / globs / numeric ids: the source and all its items do not exist for the agent
 *   SELFOSS_HIDDEN_DOMAINS   optional, comma separated host names or globs: sources whose feed URL, and items whose link, point to these hosts do not exist for the agent
 *
 * ISOLATION (verified live, Deep Research round):
 *   1. Hide-lists above (a hidden item answers "not found" - the same as a missing id; a tag / source filter naming a hidden one = an unknown one).
 *   2. Redaction: secret-like URL query parameters and user:password@ in item links and feed URLs are masked; item text is reduced to plain text and lines that look like a credential are replaced;
 *      source settings (spout params: passwords, tokens) are never returned, only title, tags, kind and the masked feed URL.
 *   3. No search oracle: Selfoss matches the query against the raw item (links, HTML), so a result is kept only when every plain word also appears in the text the agent may see.
 *   4. Aggregates (counts, top tags) are computed here from the visible items: Selfoss' /stats, /tags and /sources/stats include hidden sources.
 * Never requested: every write route, /update (fetches feeds), /opmlexport (every feed URL with its secrets), /sources (spout parameter forms), user:password in a URL (Selfoss accepts it - we never send it).
 * Redirects are never followed; answers are size-capped; timeouts everywhere.
 */
const fetch = require('node-fetch');

const TIMEOUT_MS = 15000;
const MAX_BYTES = 8 * 1024 * 1024;
const PAGE = 200;
const MAX_ITEMS = 2000;
const fail = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });
const bad = (m) => fail(m, 'validation_error', 422);
const notFound = () => fail('Not found', 'not_found', 404);

const SECRET_PARAM_RE = /(pass(?:word|wd)?|secret|token|api[_-]?key|apikey|private[_-]?key|credential|signature|sig|auth|session|jwt|otp|code|key)$/i;
const SECRET_LINE_RE = /(pass(?:word|wd)?|secret|token|api[_ -]?key|private[_ -]?key|credential|recovery[_ -]?code|seed phrase)/i;
const arr = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
const cap = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + '…' : s);
const globRe = (g) => new RegExp('^' + g.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

const v = {
  id(val, k = 'id') { const s = typeof val === 'number' ? String(val) : val; if (typeof s !== 'string' || !/^[0-9]{1,12}$/.test(s)) throw bad(`${k} must be a numeric id`); return s; },
  text(val, k, max = 200, min = 1) {
    if (typeof val !== 'string' || val.length < min || val.length > max) throw bad(`${k} must be a string of ${min} to ${max} characters`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) throw bad(`${k} contains control characters`); // eslint-disable-line no-control-regex
    return val;
  },
  int(val, k, min, max) { const n = typeof val === 'string' && /^-?\d{1,9}$/.test(val) ? Number(val) : val; if (!Number.isInteger(n) || n < min || n > max) throw bad(`${k} must be an integer ${min}..${max}`); return n; },
  tag(val, k = 'tag') { if (typeof val !== 'string' || !/^[^\s,#!"'<>&]{1,100}$/.test(val)) throw bad(`${k} must be a tag name (no spaces, 1-100 characters)`); return val; },
};

/** a URL as the agent may see it: no user:password@, secret-like query parameters and fragment masked. Not parseable = '[unparseable url]'. */
function safeUrl(u) {
  try {
    const p = new URL(u); p.username = ''; p.password = '';
    for (const k of [...p.searchParams.keys()]) if (SECRET_PARAM_RE.test(k)) p.searchParams.set(k, '[redacted]');
    if (p.hash && /(token|key|secret|password|auth|code)=/i.test(p.hash)) p.hash = '#[redacted]';
    return decodeURIComponent(p.toString()).slice(0, 2048);
  } catch (_e) { return '[unparseable url]'; }
}
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** item HTML -> plain text (no tags, no link targets, no scripts), credential-looking lines replaced. */
function safeText(html, max) {
  let t = String(html || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, '\n').replace(/<[^>]*>/g, ' ');
  t = t.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => { if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 31 && n < 0x10ffff ? String.fromCodePoint(n) : ' '; } return ENT[e.toLowerCase()] !== undefined ? ENT[e.toLowerCase()] : m; });
  t = t.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).map((l) => (SECRET_LINE_RE.test(l) ? '[line redacted: looks like a credential]' : l)).join('\n');
  return cap(t, max);
}
const safeError = (e) => (e ? cap(String(e).replace(/https?:\/\/[^\s"'<>]+/g, (u) => safeUrl(u)), 300) : '');

function createClient(env = process.env) {
  let cookie = null;
  const cfg = () => ({
    base: String(env.SELFOSS_URL || '').replace(/\/+$/, ''), user: env.SELFOSS_USER || '', password: env.SELFOSS_PASSWORD || '',
    hiddenTags: list(env.SELFOSS_HIDDEN_TAGS).map(globRe), hiddenSources: list(env.SELFOSS_HIDDEN_SOURCES), hiddenDomains: list(env.SELFOSS_HIDDEN_DOMAINS).map(globRe), showPrivate: env.SELFOSS_SHOW_PRIVATE_TAGS === '1',
  });
  const hiddenAny = (c) => c.hiddenTags.length > 0 || c.hiddenSources.length > 0 || c.hiddenDomains.length > 0 || !c.showPrivate;
  const tagHidden = (c, t) => (!c.showPrivate && String(t).startsWith('.')) || c.hiddenTags.some((re) => re.test(String(t)));
  const host = (u) => { try { return new URL(u).hostname; } catch (_e) { return ''; } };
  const srcHidden = (c, id, title, tags, feedUrl, link) => arr(tags).some((t) => tagHidden(c, t))
    || c.hiddenSources.some((h) => (/^\d+$/.test(h) ? h === String(id) : globRe(h).test(String(title))))
    || c.hiddenDomains.some((re) => re.test(host(feedUrl)) || re.test(host(link)));

  const ALLOWED = [/^\/api\/about$/, /^\/items$/, /^\/sources\/list$/];
  const LOGIN = '/login';
  async function send(method, p, { query, form, noCookie } = {}) {
    if (method === 'GET' ? !ALLOWED.some((re) => re.test(p)) : !(method === 'POST' && p === LOGIN)) throw fail('internal: request not allowed', 'internal_error', 500);
    const c = cfg();
    if (!c.base) throw fail('SELFOSS_URL is not configured', 'config_error', 500);
    const q = new URLSearchParams();
    for (const [k, val] of Object.entries(query || {})) if (val !== undefined && val !== null && val !== '') q.set(k, String(val));
    const baseUrl = new URL(c.base); const parsed = new URL(c.base + p + (q.toString() ? `?${q}` : ''));
    if (parsed.pathname !== baseUrl.pathname.replace(/\/+$/, '') + p || parsed.origin !== baseUrl.origin) throw bad('refused: the request path would leave the intended API endpoint');
    const headers = { Accept: 'application/json' }; if (cookie && !noCookie) headers.Cookie = cookie;
    const opts = { method, redirect: 'manual', headers };
    if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; opts.body = new URLSearchParams(form).toString(); }
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS); opts.signal = ctl.signal;
    let res;
    try { res = await fetch(parsed.toString(), opts); } catch (e) { clearTimeout(timer); throw fail(e.name === 'AbortError' ? 'Selfoss did not answer in time' : 'Selfoss is not reachable', 'selfoss_unreachable', 502); }
    try {
      if ([301, 302, 303, 307, 308].includes(res.status)) throw fail(`Selfoss answered a redirect (${res.status})`, 'selfoss_error', 502);
      const chunks = []; let n = 0; let over = false;
      await new Promise((resolve, reject) => {
        res.body.on('data', (d) => { if (over) return; if (n + d.length > MAX_BYTES) { over = true; res.body.destroy(); reject(fail(`Selfoss answer is larger than ${MAX_BYTES} bytes`, 'too_large', 413)); return; } n += d.length; chunks.push(d); });
        res.body.on('end', resolve); res.body.on('close', resolve); res.body.on('error', (e) => (over ? resolve() : reject(e)));
      });
      const text = Buffer.concat(chunks).toString('utf8'); let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (_e) { json = null; }
      const sc = res.headers.raw()['set-cookie']; const m = sc && /PHPSESSID=[^;]+/.exec(sc.join(';'));
      return { status: res.status, json, cookie: m ? m[0] : null };
    } catch (e) { if (e.code) throw e; throw fail('Selfoss answer could not be read', 'selfoss_error', 502); } finally { clearTimeout(timer); }
  }
  async function login() {
    const c = cfg(); if (!c.user) return false;
    const r = await send('POST', LOGIN, { form: { username: c.user, password: c.password }, noCookie: true });
    if (r.status !== 200 || !r.json || r.json.success !== true || !r.cookie) { cookie = null; throw fail('Selfoss refused the login', 'upstream_auth_error', 502); }
    cookie = r.cookie; return true;
  }
  async function get(p, query) {
    const c = cfg(); if (!cookie && c.user) await login();
    let r = await send('GET', p, { query });
    if (r.status === 403 && c.user) { cookie = null; await login(); r = await send('GET', p, { query }); }
    return r;
  }
  const upstream = (r) => {
    if (r.status === 200) return r.json;
    if (r.status === 403) throw fail('Selfoss refused the access (login needed or wrong)', 'upstream_auth_error', 502);
    if (r.status === 404) throw notFound();
    throw fail(`Selfoss answered HTTP ${r.status}`, 'selfoss_error', 502);
  };

  /** sources the agent may see: [{id,title,tags,url,kind,error,last_entry}], hidden ones dropped. Needs the login (Selfoss answers 403 anonymous). */
  async function allSources() { const c = cfg(); const j = upstream(await get('/sources/list')); return { c, rows: arr(j) }; }
  const sourceOut = (c, s) => ({ id: s.id, title: cap(String(s.title || ''), 200), tags: arr(s.tags).filter((t) => !tagHidden(c, t)), kind: String(s.spout || '').replace(/^spouts\\/, '').replace(/\\/g, '.'), feed_url: s.params && s.params.url ? safeUrl(s.params.url) : undefined, error: safeError(s.error) || undefined, last_entry: s.lastentry ? new Date(Number(s.lastentry) * 1000).toISOString() : undefined });
  async function sources() {
    const { c, rows } = await allSources();
    return { c, items: rows.filter((s) => !srcHidden(c, s.id, s.title, s.tags, s.params && s.params.url, '')).map((s) => sourceOut(c, s)), hiddenIds: new Set(rows.filter((s) => srcHidden(c, s.id, s.title, s.tags, s.params && s.params.url, '')).map((s) => String(s.id))) };
  }
  const itemOut = (c, it) => ({ id: it.id, title: cap(safeText(it.title, 400), 300), link: it.link ? safeUrl(it.link) : undefined, text: safeText(it.content, 4000) || undefined, author: it.author ? cap(safeText(it.author, 200), 100) : undefined,
    published: it.datetime, unread: !!it.unread, starred: !!it.starred, source_id: it.source, source: cap(String(it.sourcetitle || ''), 200), tags: arr(it.tags).filter((t) => !tagHidden(c, t)) });
  const visibleText = (o) => [o.title, o.text || '', o.link || '', o.source, ...o.tags, o.author || ''].join(' \n ').toLowerCase();
  const plainTerms = (q) => String(q || '').split(/\s+/).filter(Boolean).map((t) => t.replace(/^"|"$/g, '').toLowerCase()).filter(Boolean);

  /** visible items, newest first. filter: type (newest|unread|starred), tag, source (id), q. Hidden = dropped; q checked against the visible text. */
  async function items({ type, tag, source, q } = {}) {
    const c = cfg(); let hiddenIds = new Set(); if (c.user) hiddenIds = (await sources()).hiddenIds;
    const out = []; let truncated = false; const terms = plainTerms(q);
    for (let offset = 0; offset < MAX_ITEMS; offset += PAGE) {
      const rows = arr(upstream(await get('/items', { items: PAGE, offset, type, tag, source, search: q })));
      for (const it of rows) {
        if (hiddenIds.has(String(it.source)) || srcHidden(c, it.source, it.sourcetitle, it.tags, '', it.link)) continue;
        const o = itemOut(c, it); const t = visibleText(o); if (terms.every((x) => t.includes(x))) out.push(o);
      }
      if (rows.length < PAGE) break; if (offset + PAGE >= MAX_ITEMS) truncated = true;
    }
    return { items: out, truncated };
  }
  return {
    cfg, hiddenAny, tagHidden, sources, items, safeUrl,
    about: async () => { const j = upstream(await send('GET', '/api/about')) || {}; return { version: j.version ? String(j.version).slice(0, 30) : undefined, api_version: j.apiversion ? String(j.apiversion).slice(0, 30) : undefined, public_mode: j.configuration ? !!j.configuration.publicMode : undefined, auth_enabled: j.configuration ? !!j.configuration.authEnabled : undefined }; },
    login: async () => { await login(); return true; },
    item: async (id) => {
      const want = v.id(id); const rows = await items({}); const it = rows.items.find((x) => String(x.id) === want);
      if (!it) throw notFound(); return it;
    },
    tagHiddenName: (t) => tagHidden(cfg(), t),
  };
}

module.exports = { createClient, v, fail, bad, arr, cap, safeUrl, safeText };
