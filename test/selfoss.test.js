'use strict';
// node --test test/   - unit tests against a fake Selfoss (no network). Live run: /workspace/platforms/sidecar-instances/qa/plans/selfoss.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const kit = require('../src/lib/servio-sidecar-kit');
const { createApp } = require('../src/index');
const { v, safeUrl, safeText } = require('../src/services/selfossApi');
const { tools } = require('../src/tools');
const { testUsers, listen, token, call } = require('./helpers');

const seen = []; const PW = 'selfosspw-SECRET'; const LK = 'LINKSECRET99'; const NS = 'NOTESECRETXYZ';
const it = (id, src, srcTitle, tags, title, content, extra = {}) => ({ id, datetime: `2026-12-${String(10 + id).padStart(2, '0')}T09:00:00+00:00`, title, content, unread: true, starred: false, source: src, thumbnail: 'http://x/t.png', icon: 'i.png', uid: `u${id}`, link: `http://news.example.test/${id}`, updatetime: '2026-12-24T00:00:00+00:00', author: null, sourcetitle: srcTitle, tags, ...extra });
const ITEMS = [it(1, 1, 'Tech', ['news', 'dev'], 'Kubernetes released', '<p>New <b>release</b> of Kubernetes</p><script>alert(1)</script>'), it(2, 1, 'Tech', ['news', 'dev'], 'Rust grows', 'Teams adopt Rust &amp; more', { starred: true }),
  it(3, 2, 'Diary', ['private'], 'Dear diary', 'PRIVATE-DIARY-MARKER'), it(4, 3, 'Members', ['news'], 'Members digest', `<p>portal password: ${NS}</p><p>public line</p><a href="http://x/?token=${LK}">go</a>`, { link: `http://members.example.test/1?token=${LK}&view=full`, unread: false }),
  it(5, 4, 'Vault', ['.secret'], 'Vault entry', 'VAULT-MARKER'), it(6, 5, 'Bank', ['finance'], 'Bank statement', 'BANK-MARKER', { link: 'http://bank.example.test/s' })];
const SRC = [{ id: 1, title: 'Tech', tags: ['news', 'dev'], spout: 'spouts\\rss\\feed', params: { url: 'http://feeds.example.test/tech.xml' }, filter: '', error: '', lastentry: 1797000000, icon: null },
  { id: 2, title: 'Diary', tags: ['private'], spout: 'spouts\\rss\\feed', params: { url: 'http://feeds.example.test/diary.xml' }, error: '', lastentry: 1797000000 },
  { id: 3, title: 'Members', tags: ['news'], spout: 'spouts\\rss\\feed', params: { url: `http://feeds.example.test/members.xml?key=${LK}`, password: 'SRCPARAMPW' }, error: `error loading http://feeds.example.test/members.xml?key=${LK}`, lastentry: 1797000000 },
  { id: 4, title: 'Vault', tags: ['.secret'], spout: 'spouts\\rss\\feed', params: { url: 'http://feeds.example.test/vault.xml' }, error: '', lastentry: 1797000000 },
  { id: 5, title: 'Bank', tags: ['finance'], spout: 'spouts\\rss\\feed', params: { url: 'http://bank.example.test/f.xml' }, error: '', lastentry: 1797000000 }];
function upstream() {
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; }); req.on('end', () => {
      const u = new URL(req.url, 'http://x'); seen.push({ method: req.method, path: u.pathname, search: u.search, cookie: req.headers.cookie, body: raw });
      const send = (st, b, h = {}) => { res.writeHead(st, { 'content-type': 'application/json', ...h }); res.end(typeof b === 'string' ? b : JSON.stringify(b)); };
      if (u.pathname === '/api/about') return send(200, { version: '2.19', apiversion: '6.0.0', configuration: { publicMode: false, authEnabled: true, userCss: 'SECRETCSS' } });
      if (u.pathname === '/login' && req.method === 'POST') { const f = new URLSearchParams(raw); return f.get('password') === PW ? send(200, { success: true }, { 'set-cookie': 'PHPSESSID=sess123; path=/; HttpOnly' }) : send(200, { success: false }); }
      if (req.headers.cookie !== 'PHPSESSID=sess123') return send(403, 'Access forbidden!');
      if (u.pathname === '/sources/list') return send(200, SRC);
      if (u.pathname === '/items') {
        const sp = u.searchParams; let rows = ITEMS.slice().sort((a, b) => b.id - a.id);
        if (sp.get('type') === 'unread') rows = rows.filter((x) => x.unread); if (sp.get('type') === 'starred') rows = rows.filter((x) => x.starred);
        if (sp.get('tag')) rows = rows.filter((x) => x.tags.includes(sp.get('tag'))); if (sp.get('source')) rows = rows.filter((x) => String(x.source) === sp.get('source'));
        if (sp.get('search')) rows = rows.filter((x) => sp.get('search').toLowerCase().split(/\s+/).every((t) => JSON.stringify(x).toLowerCase().includes(t)));
        const off = Number(sp.get('offset') || 0); return send(200, rows.slice(off, off + Number(sp.get('items') || 50)));
      }
      return send(404, {});
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
async function setup(extra = {}) {
  const up = await upstream();
  const app = createApp({ upstreamEnv: { SELFOSS_URL: up.url, SELFOSS_USER: 'qa', SELFOSS_PASSWORD: PW, ...extra }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app); const tok = await token(s.base, { user: 'reader', scope: 'read' });
  return { up, s, tok, close: () => { s.srv.close(); up.srv.close(); } };
}
const run = async (x, name, body) => { const r = await call(x.s.base, `selfoss.${name}`, x.tok, body); return { status: r.status, text: await r.text() }; };
const data = (r) => JSON.parse(r.text).data;

test('manifest: 8 read-only tools, no write tool', () => {
  const t = tools({});
  assert.strictEqual(t.length, 8);
  for (const x of t) { assert.strictEqual(x.required_scope, 'read'); assert.strictEqual(x.input_schema.additionalProperties, false); assert.ok(x.annotations.readOnlyHint); assert.ok(/^selfoss\.(get|list|search)[A-Z]/.test(x.name), x.name); }
  assert.ok(!t.some((x) => /(add|create|update|delete|mark|star|import|export)/i.test(x.name)));
});

test('no token -> 401; with token tools answer; the Selfoss password never leaves', async () => {
  const x = await setup();
  try { assert.strictEqual((await call(x.s.base, 'selfoss.listItems', null, {})).status, 401); const ok = await run(x, 'listItems', {}); assert.strictEqual(ok.status, 200); assert.strictEqual(data(ok).total, 5);
    for (const n of ['listItems', 'listSources', 'getServerInfo', 'getFeedOverview', 'listTags']) { const r = await run(x, n, {}); assert.ok(!r.text.includes(PW) && !r.text.includes('sess123') && !r.text.includes('SECRETCSS'), n); } } finally { x.close(); }
});

test('link secret / feed secret / credential line / HTML / thumbnail leave nothing behind', async () => {
  const x = await setup();
  try {
    for (const [n, b] of [['listItems', {}], ['getItem', { id: '4' }], ['searchItems', { query: 'digest' }], ['listSources', {}], ['getSource', { id: '3' }], ['getFeedOverview', {}]]) {
      const r = await run(x, n, b); assert.strictEqual(r.status, 200, n);
      for (const bad of [LK, NS, 'SRCPARAMPW', '<script', '<p>', 'alert(1)', 't.png', 'i.png']) assert.ok(!r.text.includes(bad), n + ' leaks ' + bad);
    }
    const i4 = data(await run(x, 'getItem', { id: '4' })).item; assert.ok(i4.link.includes('token=[redacted]') && i4.text.includes('public line') && i4.text.includes('[line redacted'));
    assert.ok(data(await run(x, 'getSource', { id: '3' })).source.feed_url.includes('key=[redacted]'));
    assert.strictEqual(data(await run(x, 'getItem', { id: '1' })).item.text, 'New release of Kubernetes');
  } finally { x.close(); }
});

test('hide-lists: tags, sources, domains and private dot-tags vanish; hidden = missing', async () => {
  const x = await setup({ SELFOSS_HIDDEN_TAGS: 'private', SELFOSS_HIDDEN_DOMAINS: 'bank.*' });
  try {
    assert.deepStrictEqual(data(await run(x, 'listItems', {})).items.map((b) => b.id).sort(), [1, 2, 4]);
    for (const id of ['3', '5', '6', '99']) assert.strictEqual((await run(x, 'getItem', { id })).status, 404, id);
    for (const id of ['2', '4', '5']) assert.strictEqual((await run(x, 'getSource', { id })).status, 404, id);
    const tags = data(await run(x, 'listTags', {})).tags.map((t) => t.name); assert.deepStrictEqual(tags, ['dev', 'news']);
    assert.strictEqual(data(await run(x, 'listItems', { tag: 'private' })).total, 0); assert.strictEqual(data(await run(x, 'listItems', { tag: '.secret' })).total, 0);
    for (const q of ['diary', 'PRIVATE-DIARY-MARKER', 'VAULT-MARKER', 'bank']) assert.strictEqual(data(await run(x, 'searchItems', { query: q })).total, 0, q);
    const ov = data(await run(x, 'getFeedOverview', {})); assert.strictEqual(ov.items, 3); assert.ok(!JSON.stringify(ov).includes('Diary'));
    assert.deepStrictEqual(data(await run(x, 'listSources', {})).sources.map((s) => s.id).sort(), [1, 3]);
    const y = await setup({ SELFOSS_HIDDEN_SOURCES: 'Tech,3', SELFOSS_SHOW_PRIVATE_TAGS: '1' });
    try { assert.deepStrictEqual(data(await run(y, 'listItems', {})).items.map((b) => b.id).sort(), [3, 5, 6]); } finally { y.close(); }
  } finally { x.close(); }
});

test('search oracle closed: a term that only occurs in a masked link part or redacted line finds nothing', async () => {
  const x = await setup();
  try {
    assert.strictEqual(data(await run(x, 'searchItems', { query: LK })).total, 0); assert.strictEqual(data(await run(x, 'searchItems', { query: NS })).total, 0);
    assert.strictEqual(data(await run(x, 'searchItems', { query: 'digest' })).total, 1); assert.strictEqual(data(await run(x, 'searchItems', { query: 'rust' })).total, 1);
  } finally { x.close(); }
});

test('filters, paging, aggregates over the visible items only', async () => {
  const x = await setup({ SELFOSS_HIDDEN_TAGS: 'private' });
  try {
    assert.deepStrictEqual(data(await run(x, 'listItems', { type: 'starred' })).items.map((b) => b.id), [2]);
    assert.deepStrictEqual(data(await run(x, 'listItems', { type: 'unread' })).items.map((b) => b.id), [6, 2, 1]);
    assert.strictEqual(data(await run(x, 'listItems', { source: '1' })).total, 2);
    const p2 = data(await run(x, 'listItems', { page: 2, page_size: 2 })); assert.strictEqual(p2.count, 2); assert.strictEqual(p2.total, 4);
    const ov = data(await run(x, 'getFeedOverview', {})); assert.strictEqual(ov.unread, 3); assert.strictEqual(ov.starred, 1);
    assert.strictEqual(data(await run(x, 'getServerInfo', {})).version, '2.19');
  } finally { x.close(); }
});

test('only GET reaches the upstream (plus the one login POST), only allow-listed paths, never credentials in a URL', async () => {
  const x = await setup();
  try {
    seen.length = 0;
    for (const [n, b] of [['listItems', {}], ['getItem', { id: '1' }], ['listTags', {}], ['listSources', {}], ['getSource', { id: '1' }], ['getFeedOverview', {}], ['searchItems', { query: 'a' }], ['getServerInfo', {}]]) await run(x, n, b);
    for (const s of seen) { assert.ok(s.method === 'GET' || (s.method === 'POST' && s.path === '/login'), s.method + s.path); assert.ok(/^\/(api\/about|items|sources\/list|login)$/.test(s.path), s.path); assert.ok(!/password|username|PW/.test(s.search), s.search); }
    assert.strictEqual(seen.filter((s) => s.method === 'POST').length, 1, 'one login, session reused');
  } finally { x.close(); }
});

test('validation refused before any upstream call', async () => {
  const x = await setup();
  try {
    seen.length = 0;
    for (const [n, b] of [['getItem', {}], ['getItem', { id: 'abc' }], ['getItem', { id: '../x' }], ['getItem', { id: '1', evil: 1 }], ['listItems', { tag: 'a b' }], ['listItems', { type: 'all' }], ['listItems', { source: 'x' }], ['listItems', { page_size: 101 }], ['listItems', { page: 0 }],
      ['searchItems', {}], ['searchItems', { query: 'x'.repeat(201) }], ['getSource', { id: 'q' }], ['getServerInfo', { x: 1 }]]) assert.strictEqual((await run(x, n, b)).status, 422, JSON.stringify([n, b]));
    assert.strictEqual(seen.length, 0, JSON.stringify(seen));
  } finally { x.close(); }
});

test('wrong login / unreachable upstream: generic errors without the password', async () => {
  const y = await setup({ SELFOSS_PASSWORD: 'wrong-xyz' });
  try { const r = await run(y, 'listItems', {}); assert.strictEqual(r.status, 502); assert.ok(!r.text.includes('wrong-xyz') && !r.text.includes(PW)); } finally { y.close(); }
  const z = await setup({ SELFOSS_URL: 'http://127.0.0.1:9' });
  try { assert.strictEqual((await run(z, 'listTags', {})).status, 502); } finally { z.close(); }
});

test('helpers: safeUrl / safeText / validators', () => {
  assert.strictEqual(safeUrl('https://u:p@x.test/a?token=Z&b=1#f'), 'https://x.test/a?token=[redacted]&b=1#f'); assert.strictEqual(safeUrl('nonsense'), '[unparseable url]');
  assert.strictEqual(safeText('<p>a</p><p>password x</p><p>b &amp; c</p>', 100), 'a\n[line redacted: looks like a credential]\nb & c'); assert.throws(() => v.id('x')); assert.throws(() => v.tag('a b'));
});
