'use strict';
/**
 * Selfoss AI Connect - Servio sidecar for Selfoss (self-hosted RSS reader / feed aggregator), over its JSON API.
 *
 * 2.0.0 is a rewrite (Deep Research round, 2026-12-24). 1.x had no inbound auth (anyone who reached the port could read, change and DELETE every source with the Selfoss login from the environment), listened on 0.0.0.0,
 * returned raw answers (links with embedded tokens, feed settings with their passwords) and the free package held every write tool. Now:
 *   - inbound: OAuth 2 + PKCE, scope check, per-user rate limit, 127.0.0.1 bind (servio-sidecar-kit 1.2.0, vendored in src/lib);
 *   - upstream: src/services/selfossApi.js - GET only on a fixed allow-list (Selfoss has one all-powerful login, so the allow-list IS the read-only guarantee), operator hide-lists (tags, sources, domains), link / text redaction, no search oracle, aggregates computed from visible items;
 *   - core = 8 READ tools (src/tools.js). Every write and /update, /opmlexport: Pro / gone.
 * Run: SELFOSS_URL=... SELFOSS_USER=... SELFOSS_PASSWORD=... [SELFOSS_HIDDEN_TAGS=private,secret-*] [SELFOSS_HIDDEN_SOURCES=Diary,7] [SELFOSS_HIDDEN_DOMAINS=bank.example.com]
 *      SERVIO_PUBLIC_URL=https://... SERVIO_USERS_FILE=... node src/index.js   (listens on 127.0.0.1:${PORT:-3383})
 */
const express = require('express');
const { createServio, listen } = require('./lib/servio-sidecar-kit');
const { createClient } = require('./services/selfossApi');
const { tools } = require('./tools');

const PORT = 3383;

function createApp(opts = {}) {
  const api = opts.api || createClient(opts.upstreamEnv || process.env);
  const servio = createServio({
    slug: 'selfoss-ai-connect',
    name: 'Selfoss AI Connect',
    version: require('../package.json').version,
    description: 'Selfoss (self-hosted RSS reader): feed items, sources and tags as read-only Servio tools',
    tools: tools(api),
    port: PORT,
    env: opts.env,
    dataDir: opts.dataDir,
    users: opts.users,
    clients: opts.clients,
    execute: async (tool, params) => tool.handler(params || {}),
  });
  return servio.mount(express(), express);
}

if (require.main === module) {
  listen(createApp(), { port: Number(process.env.PORT || PORT), label: 'Selfoss AI Connect' });
}

module.exports = { createApp };
